"""Resumable uploads. Each acknowledged part is an independent v1 encrypted file."""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import time
from pathlib import Path

from .constants import DEFAULT_CHUNK_SIZE, TEMP_PREFIX
from .crypto import iter_decrypted, read_header_path, verify_file, write_encrypted_stream
from .errors import CryptoboxError, UnsafePath
from .file_ops import ID, available_names, check_name, describe, directory, private_dir, rename_exclusive
from .util import fsync_directory, id_to_relative, path_to_id, safe_join
from .vault import VaultSession, _atomic_json

PART = 4 * DEFAULT_CHUNK_SIZE


class Uploads:
    def __init__(self, session: VaultSession):
        self.session = session
        self.base = private_dir(session.control_dir, "uploads")

    def folder(self, key: str) -> Path:
        if not ID.fullmatch(key):
            raise UnsafePath("上传标识无效")
        path = self.base / key
        if path.is_symlink() or getattr(path, "is_junction", lambda: False)():
            raise UnsafePath("任务目录异常")
        return path

    def save(self, record: dict) -> dict:
        _atomic_json(self.folder(record["id"]) / "task.json", record)
        return record

    def get(self, key: str) -> dict:
        folder = self.folder(key)
        record = json.loads((folder / "task.json").read_text("utf-8"))
        if (not isinstance(record, dict) or record.get("id") != key
                or record.get("vault") != self.session.vault_id.hex()):
            raise UnsafePath("任务不属于当前保险箱")
        check_name(record["name"])
        if record.get("pending"):
            path = safe_join(self.session.root, id_to_relative(record["pending"]))
            if not (folder / "assembled").exists() and path.is_file() and read_header_path(path, self.session).file_id.hex() == record["file_id"]:
                return self.finished(record, path)
            if not (folder / "assembled").exists():
                raise UnsafePath("请确认已提交文件的位置，避免重复上传")
        return record

    def listing(self) -> list[dict]:
        tasks = []
        for folder in self.base.iterdir():
            if ID.fullmatch(folder.name):
                try:
                    task = self.get(folder.name)
                except (CryptoboxError, OSError, KeyError, TypeError, ValueError):
                    # Keep incomplete metadata for recovery without hiding healthy tasks.
                    tasks.append({"id": folder.name, "error": "记录异常，请保留暂存目录并检查备份"})
                    continue
                if not task.get("result"):
                    tasks.append(task)
                elif task["completed"] < time.time() - 7 * 86400:
                    shutil.rmtree(folder)
        return tasks

    def start(self, key: str, name: str, target: str, size: int, fingerprint: str) -> dict:
        folder = self.folder(key)
        if folder.exists():
            old = self.get(key)
            if (old["name"], old["target"], old["size"], old["fingerprint"]) != (name, target, size, fingerprint):
                raise UnsafePath("上传任务与所选文件不匹配")
            return old
        check_name(name)
        parent = directory(self.session, target)
        st = parent.stat()
        folder.mkdir(mode=0o700)
        fsync_directory(self.base)
        try:
            return self.save(dict(id=key, vault=self.session.vault_id.hex(), name=name, target=target,
                                  parent=[st.st_dev, st.st_ino], size=size, fingerprint=fingerprint,
                                  offset=0, hashes=[], part_size=PART))
        except Exception:
            if not (folder / "task.json").exists():
                folder.rmdir()
            raise

    def accept(self, key: str, offset: int, data: bytes) -> dict:
        task = self.get(key)
        digest = hashlib.sha256(data).hexdigest()
        if offset < task["offset"] and offset % PART == 0 and digest == task["hashes"][offset // PART]:
            return {"offset": task["offset"]}
        if offset != task["offset"] or not data or len(data) != min(PART, task["size"] - offset):
            raise UnsafePath("分片位置或长度不匹配，请重新获取进度")
        folder = self.folder(key)
        temp = folder / (TEMP_PREFIX + "part")
        temp.unlink(missing_ok=True)
        blocks = (data[i:i + DEFAULT_CHUNK_SIZE] for i in range(0, len(data), DEFAULT_CHUNK_SIZE))
        try:
            write_encrypted_stream(temp, self.session, len(data), blocks)
            os.replace(temp, folder / f"{offset}.part")
            task["offset"] += len(data)
            task["hashes"].append(digest)
            self.save(task)
        finally:
            temp.unlink(missing_ok=True)
        return {"offset": task["offset"]}

    def finished(self, task: dict, path: Path) -> dict:
        task.pop("pending", None)
        task.update(result=describe(self.session, path), completed=time.time())
        self.save(task)
        for part in self.folder(task["id"]).glob("*.part"):
            part.unlink(missing_ok=True)
        return task

    def finish(self, key: str, interrupted) -> dict:
        task = self.get(key)
        if task.get("result"):
            return task
        if task["offset"] != task["size"]:
            raise UnsafePath("上传尚未完成")
        if hashlib.sha256("".join(task["hashes"]).encode()).hexdigest() != task["fingerprint"]:
            raise UnsafePath("源文件内容已改变，请取消任务后重新选择")
        folder = self.folder(key)

        def blocks():
            for i, expected in enumerate(task["hashes"]):
                part = folder / f"{i * PART}.part"
                if part.is_symlink():
                    raise UnsafePath("分片异常")
                digest = hashlib.sha256()
                for chunk in iter_decrypted(part, self.session):
                    if interrupted():
                        raise CryptoboxError("保险箱已锁定，请解锁后继续")
                    digest.update(chunk)
                    yield chunk
                if digest.hexdigest() != expected:
                    raise CryptoboxError("上传分片不一致")
        assembled = folder / "assembled"
        temp = folder / (TEMP_PREFIX + "assembled")
        temp.unlink(missing_ok=True)
        try:
            if not assembled.exists():
                write_encrypted_stream(temp, self.session, task["size"], blocks())
                os.replace(temp, assembled)
            if assembled.is_symlink():
                raise UnsafePath("任务文件异常")
            header = verify_file(assembled, self.session, full=True)
            if interrupted():
                raise CryptoboxError("请解锁后继续")
            parent = directory(self.session, task["target"])
            st = parent.stat()
            if task["parent"] != [st.st_dev, st.st_ino]:
                raise UnsafePath("原目标文件夹已改变")
            for dest in available_names(parent / task["name"]):
                if dest.exists():
                    continue
                task.update(pending=path_to_id(dest.relative_to(self.session.root)), file_id=header.file_id.hex())
                self.save(task)
                try:
                    rename_exclusive(assembled, dest)
                except FileExistsError:
                    continue
                return self.finished(task, dest)
        finally:
            temp.unlink(missing_ok=True)
        raise AssertionError

    def cancel(self, key: str) -> None:
        if self.folder(key).exists():
            task = self.get(key)
            if not task.get("result"):
                shutil.rmtree(self.folder(key))
