"""File operations for one unlocked vault. The caller serializes mutations."""
from __future__ import annotations

import ctypes
import hashlib
import itertools
import json
import os
import re
import shutil
import stat
import sys
import time
import uuid
from pathlib import Path

from .constants import CONTROL_DIR, TEMP_PREFIX
from .crypto import read_header_path
from .errors import CryptoboxError, UnsafePath
from .util import current_executable, fsync_directory, id_to_relative, path_to_id, safe_join
from .vault import VaultSession, _atomic_json

ID = re.compile("[0-9a-f]{32}")
DAYS = (0, 7, 30, 90)


def check_name(name: str) -> str:
    if (not name or name in (".", "..") or name.endswith((" ", "."))
            or name.casefold() == CONTROL_DIR or name.startswith(TEMP_PREFIX)
            or any(ord(c) < 32 or c in '/\\:*?"<>|' for c in name)
            or len(os.fsencode(name)) > 255
            or re.fullmatch(r"(?i)(con|prn|aux|nul|com[1-9]|lpt[1-9])", name.split(".")[0])):
        raise UnsafePath("文件名无效或过长")
    return name


def revision(st: os.stat_result) -> str:
    values = (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)
    return hashlib.blake2s(repr(values).encode(), digest_size=16).hexdigest()


def private_dir(parent: Path, name: str) -> Path:
    path = parent / name
    if parent.is_symlink() or path.is_symlink() or getattr(path, "is_junction", lambda: False)():
        raise UnsafePath("内部目录不能使用链接")
    path.mkdir(mode=0o700, exist_ok=True)
    return path


def rename_exclusive(src: Path, dest: Path) -> None:
    """Publish without a check-then-overwrite window, including directory moves."""
    if sys.platform == "win32":
        os.rename(src, dest)
    else:
        libc = ctypes.CDLL(None, use_errno=True)
        if sys.platform == "darwin":
            result = libc.renamex_np(os.fsencode(src), os.fsencode(dest), 4)  # RENAME_EXCL
        elif hasattr(libc, "renameat2"):
            result = libc.renameat2(-100, os.fsencode(src), -100, os.fsencode(dest), 1)
        else:
            raise UnsafePath("当前系统不支持无覆盖移动")
        if result:
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code), str(dest))
    fsync_directory(dest.parent)
    if src.parent != dest.parent:
        fsync_directory(src.parent)


def available_names(target: Path, directory: bool = False):
    yield target
    suffix = "" if directory else target.suffix
    stem = target.name.removesuffix(suffix)
    for number in itertools.count(1):
        tag = f" ({number}){suffix}"
        while stem and len(os.fsencode(stem + tag)) > 255:
            stem = stem[:-1]
        if not stem:
            raise UnsafePath("文件名过长")
        yield target.with_name(stem + tag)


def publish(source: Path, target: Path) -> Path:
    for dest in available_names(target, source.is_dir()):
        try:
            rename_exclusive(source, dest)
            return dest
        except FileExistsError:
            continue
    raise AssertionError


def inspect_item(path: Path, session: VaultSession) -> int:
    """Reject unsupported trees as a whole before moving, copying or trashing."""
    size = 0
    stack = [path]
    executable = current_executable()
    while stack:
        item = stack.pop()
        st = item.lstat()
        if (item == executable or item.name.startswith(TEMP_PREFIX) or item.name.casefold() == CONTROL_DIR
                or getattr(item, "is_junction", lambda: False)()):
            raise UnsafePath("包含保留路径或程序文件")
        if stat.S_ISDIR(st.st_mode):
            stack.extend(item.iterdir())
        elif stat.S_ISREG(st.st_mode) and st.st_nlink == 1:
            size += read_header_path(item, session).plain_size
        else:
            raise UnsafePath("不支持链接或特殊文件")
    return size


def directory(session: VaultSession, path_id: str) -> Path:
    path = safe_join(session.root, id_to_relative(path_id))
    if not path.is_dir():
        raise UnsafePath("目标目录不存在，请重新选择")
    return path


def describe(session: VaultSession, path: Path) -> dict:
    return {"id": path_to_id(path.relative_to(session.root)), "name": path.name,
            "revision": revision(path.lstat())}


def mutate(session: VaultSession, action: str, item: dict, target: str, name: str) -> dict:
    if action == "mkdir":
        dest = directory(session, target) / check_name(name)
        dest.mkdir()
        return describe(session, dest)
    rel = id_to_relative(item["id"])
    if not rel.parts:
        raise UnsafePath("不能操作保险箱根目录")
    source = safe_join(session.root, rel)
    if revision(source.lstat()) != item["revision"]:
        raise UnsafePath("项目已改变，请刷新后重试")
    size = inspect_item(source, session)
    if revision(source.lstat()) != item["revision"]:
        raise UnsafePath("检查期间项目已发生变化，请刷新后重试")
    if action == "trash":
        return Trash(session).put(source, size)
    if action == "rename":
        dest = source.with_name(check_name(name))
        if dest.name != source.name:
            rename_exclusive(source, dest)
        return describe(session, dest)
    parent = directory(session, target)
    if parent.is_relative_to(source):
        raise UnsafePath("不能放入自身或子目录")
    if action == "move":
        if source.parent == parent:
            return describe(session, source)
        return describe(session, publish(source, parent / source.name))
    if action != "copy":
        raise UnsafePath("不支持的操作")
    temporary = parent / (TEMP_PREFIX + uuid.uuid4().hex)
    try:
        if source.is_dir():
            shutil.copytree(source, temporary, symlinks=True)
        else:
            shutil.copyfile(source, temporary, follow_symlinks=False)
        if revision(source.lstat()) != item["revision"]:
            raise UnsafePath("复制时源文件已发生变化")
        # Validate the staged tree without following links introduced during copying.
        if temporary.is_symlink():
            raise UnsafePath("不支持链接")
        if temporary.is_dir():
            copied = sum(inspect_item(p, session) for p in temporary.iterdir())
        else:
            copied = read_header_path(temporary, session).plain_size
        if copied != size:
            raise UnsafePath("复制时文件内容已变化")
        return describe(session, publish(temporary, parent / source.name))
    finally:
        if temporary.is_dir() and not temporary.is_symlink():
            shutil.rmtree(temporary)
        else:
            temporary.unlink(missing_ok=True)


def batch(session: VaultSession, action: str, items: list[dict], target: str, name: str) -> list[dict]:
    results = []
    seen = set()
    selected = {id_to_relative(i["id"]) for i in items}
    for item in items:
        rel = id_to_relative(item["id"])
        if rel in seen or any(parent in selected for parent in rel.parents):
            results.append({"source": item["id"], "status": "skipped"})
            continue
        seen.add(rel)
        try:
            result = mutate(session, action, item, target, name)
            results.append({"source": item["id"], "status": "ok", **result})
        except (OSError, CryptoboxError, ValueError) as exc:
            message = "名称已存在，请另选名称" if isinstance(exc, FileExistsError) else str(exc)
            results.append({"source": item["id"], "status": "error", "error": message})
    return results


class Trash:
    def __init__(self, session: VaultSession):
        self.session = session
        self.base = private_dir(session.control_dir, "trash")
        self.policy = self.base / "policy.json"

    def put(self, source: Path, size: int) -> dict:
        # Never remove a user's original if this name cannot be restored.
        check_name(source.name)
        key = uuid.uuid4().hex
        folder = private_dir(self.base, key)
        relative = source.relative_to(self.session.root)
        entry = {"id": key, "name": source.name, "parent": path_to_id(relative.parent),
                 "path": relative.as_posix(), "size": size, "deleted": time.time(),
                 "directory": source.is_dir()}
        # The presence of data is the commit marker. No index is required to recover it.
        _atomic_json(folder / "info.json", entry)
        fsync_directory(self.base)
        try:
            rename_exclusive(source, folder / "data")
        except OSError:
            if not (folder / "data").exists() and source.exists():
                (folder / "info.json").unlink(missing_ok=True)
                folder.rmdir()
            raise
        return entry

    def entry(self, key: str) -> dict:
        if not ID.fullmatch(key):
            raise UnsafePath("回收站标识无效")
        folder = self.base / key
        meta = folder / "info.json"
        data = folder / "data"
        if any(p.is_symlink() or getattr(p, "is_junction", lambda: False)() for p in (folder, meta, data)):
            raise UnsafePath("异常回收站记录")
        info = json.loads(meta.read_text("utf-8"))
        if (not isinstance(info, dict) or info.get("id") != key or not data.exists()
                or not isinstance(info.get("deleted"), (float, int)) or not 0 < info["deleted"] <= time.time()
                or not isinstance(info.get("size"), int) or info["size"] < 0 or not isinstance(info.get("name"), str)
                or not isinstance(info.get("parent"), str) or not isinstance(info.get("path"), str)
                or info.get("directory") != data.is_dir()):
            raise UnsafePath("回收站记录不完整")
        check_name(info["name"])
        if (id_to_relative(info["parent"]) / info["name"]).as_posix() != info["path"]:
            raise UnsafePath("回收站原路径不一致")
        return info

    def listing(self) -> dict:
        errors = []
        days = 0
        entries = []
        if self.policy.exists():
            try:
                policy = json.loads(self.policy.read_text("utf-8"))
                if not isinstance(policy, dict) or policy.get("days") not in DAYS:
                    raise ValueError
                days = policy["days"]
            except (ValueError, OSError):
                errors.append("清理策略异常，已暂停自动清理")
        for folder in self.base.iterdir():
            if ID.fullmatch(folder.name):
                try:
                    entries.append(self.entry(folder.name))
                except (CryptoboxError, ValueError, OSError):
                    errors.append(f"记录异常，已保留 {folder.name}")
        entries.sort(key=lambda i: i["deleted"], reverse=True)
        return {"entries": entries, "days": days, "errors": errors}

    def remove(self, key: str, *, restore: bool, target: str | None = None) -> dict:
        info = self.entry(key)
        folder = self.base / key
        data = folder / "data"
        result = {}
        if restore:
            dest = directory(self.session, target if target is not None else info["parent"])
            inspect_item(data, self.session)
            result = describe(self.session, publish(data, dest / info["name"]))
        elif data.is_dir():
            shutil.rmtree(data)
        else:
            data.unlink()
        (folder / "info.json").unlink()
        folder.rmdir()
        return result

    def clean(self) -> dict:
        result = self.listing()
        if not result["days"]:
            return result
        keep = []
        for item in result["entries"]:
            if item["deleted"] + result["days"] * 86400 <= time.time():
                try:
                    if inspect_item(self.base / item["id"] / "data", self.session) != item["size"]:
                        raise UnsafePath("回收站内容已变化")
                    self.remove(item["id"], restore=False)
                    continue
                except (OSError, CryptoboxError, ValueError):
                    result["errors"].append(f"清理失败，已保留 {item['name']}")
            keep.append(item)
        result["entries"] = keep
        return result
