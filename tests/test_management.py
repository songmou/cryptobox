import hashlib
import io
import json
import time
from pathlib import Path
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient

from cryptobox.api import create_app
from cryptobox.file_ops import Trash
from cryptobox.service import RuntimeState
from cryptobox.uploads import PART
from cryptobox.util import path_to_id


def ready(client):
    for _ in range(200):
        status = client.get("/api/status").json()
        if status["operation"]["phase"] == "ready":
            return
        time.sleep(.01)
    pytest.fail(str(status))


@pytest.fixture
def drive(tmp_path):
    (tmp_path / "a.txt").write_bytes(b"first")
    (tmp_path / "folder").mkdir()
    runtime = RuntimeState(tmp_path)
    with TestClient(create_app(runtime, "open")) as client:
        client.get("/?token=open")
        client.headers["X-Cryptobox-CSRF"] = client.get("/api/status").json()["csrf"]
        token = client.get("/api/init/preview").json()["confirmation"]
        response = client.post("/api/init", json=dict(password="a", password_confirmation="a", confirmation=token))
        assert response.is_success, response.text
        ready(client)
        yield client, runtime


def entries(client):
    return {e["name"]: e for e in client.get("/api/tree").json()["entries"]}


def op(client, action, items=(), **kwargs):
    response = client.post("/api/files", json=dict(action=action, items=list(items), **kwargs))
    assert response.is_success, response.text
    ready(client)
    return response.json()["results"]


def test_init_preview_must_match(tmp_path):
    other = tmp_path / "other"
    other.mkdir()
    runtime = RuntimeState(tmp_path)
    with TestClient(create_app(runtime, "open")) as c:
        c.get("/?token=open")
        c.headers["X-Cryptobox-CSRF"] = c.get("/api/status").json()["csrf"]
        token = c.get("/api/init/preview").json()["confirmation"]
        assert c.put("/api/root", json={"path": str(other)}).is_success
        for value in ("", token):
            assert c.post("/api/init", json=dict(password="x", password_confirmation="x", confirmation=value)).status_code == 409
        assert not runtime.manager.initialized
        assert not (tmp_path / ".cryptobox").exists()


def test_files_batch_renames_and_empty_zip(drive):
    c, runtime = drive
    first = entries(c)["a.txt"]
    assert op(c, "mkdir", name="相册")[0]["status"] == "ok"
    assert op(c, "mkdir", name="../oops")[0]["status"] == "error"
    assert op(c, "rename", [first], name="旅行.txt")[0]["status"] == "ok"
    selected = entries(c)["旅行.txt"]
    assert op(c, "copy", [selected, selected])[1]["status"] == "skipped"
    assert op(c, "copy", [selected])[0]["name"] == "旅行 (2).txt"
    target = entries(c)["folder"]["id"]
    assert op(c, "move", [selected], target=target)[0]["status"] == "ok"
    assert op(c, "move", [entries(c)["folder"]], target=target)[0]["status"] == "error"
    ticket = c.post("/api/export-ticket", json={"ids": [target, entries(c)["相册"]["id"]]}).json()
    with ZipFile(io.BytesIO(c.get(ticket["url"]).content)) as archive:
        assert sorted(archive.namelist()) == ["folder/旅行.txt", "相册/"]
        assert archive.read("folder/旅行.txt") == b"first"
    stale = entries(c)["旅行 (1).txt"]
    (runtime.root / stale["name"]).write_bytes(b"replacement")
    assert op(c, "trash", [stale])[0]["status"] == "error"


def test_only_trash_password_restart_recovery(drive):
    c, runtime = drive
    deleted = op(c, "trash", [entries(c)["a.txt"]])[0]
    assert "a.txt" not in entries(c)
    assert c.post("/api/password", json=dict(new_password="b", confirmation="b")).is_success
    ready(c)
    assert c.post("/api/verify").is_success
    ready(c)
    assert c.post("/api/lock").is_success
    runtime.manager.meta_path.unlink()
    runtime = RuntimeState(runtime.root)
    with TestClient(create_app(runtime, "again")) as new:
        new.get("/?token=again")
        new.headers["X-Cryptobox-CSRF"] = new.get("/api/auth/status").json()["csrf"]
        assert new.post("/api/unlock", json={"password": "b"}).is_success
        ready(new)
        assert new.get("/api/trash").json()["entries"][0]["id"] == deleted["id"]
        restored = new.post("/api/trash", json=dict(action="restore", ids=[deleted["id"]])).json()
        assert restored["results"][0]["status"] == "ok"
        assert new.get("/api/download/" + deleted_file_id()).content == b"first"


def deleted_file_id():
    return path_to_id(Path("a.txt"))


@pytest.mark.parametrize("days", [0, 7, 30, 90])
def test_trash_policy(drive, days):
    c, runtime = drive
    record = op(c, "trash", [entries(c)["a.txt"]])[0]
    trash = Trash(runtime.session)
    record["deleted"] -= (days or 100) * 86400 + 1
    (trash.base / record["id"] / "info.json").write_text(json.dumps(record))
    response = c.post("/api/trash", json={"action": "policy", "days": days})
    assert response.json()["days"] == days
    assert len(response.json()["entries"]) == (0 if days else 1)


def test_upload_resumes_and_retries_once(drive):
    c, runtime = drive
    key = "a" * 32
    data = [b"x" * PART, b"last"]
    digest = hashlib.sha256("".join(hashlib.sha256(part).hexdigest() for part in data).encode()).hexdigest()
    request = dict(id=key, name="a.txt", fingerprint=digest, size=PART + 4)
    assert c.post("/api/uploads", json=request).is_success
    url = f"/api/uploads/{key}"
    for _ in range(2):
        assert c.put(url + "?offset=0", content=data[0]).json()["offset"] == PART
    assert c.put(url + "?offset=0", content=b"wrong").status_code == 409
    assert c.post(url + "/finish").status_code == 409
    assert c.post("/api/lock").is_success
    assert c.post("/api/unlock", json={"password": "a"}).is_success
    ready(c)
    assert c.get("/api/uploads").json()["tasks"][0]["offset"] == PART
    assert c.post("/api/password", json=dict(new_password="b", confirmation="b")).is_success
    ready(c)
    assert c.post("/api/uploads", json=request).json()["offset"] == PART
    assert c.put(url + f"?offset={PART}", content=data[1]).is_success
    for _ in range(2):
        finish = c.post(url + "/finish")
        assert finish.is_success, finish.text
        result = finish.json()["result"]
        assert result["name"] == "a (1).txt"
        ready(c)
    assert c.get("/api/download/" + result["id"]).content == b"".join(data)
    assert c.get("/api/download/" + deleted_file_id()).content == b"first"
    assert c.get("/api/uploads").json()["tasks"] == []
    assert len(entries(c)) == 3


def test_filtered_preview_and_stale_workspace(drive):
    c, runtime = drive
    original = entries(c)["a.txt"]
    duplicate = op(c, "copy", [original])[0]
    selected = c.get("/api/tree/neighbors", params={"file_id": duplicate["id"], "query": "(1)"}).json()
    assert selected == {"previous": None, "next": None}
    rejected = c.post("/api/files", headers={"X-Cryptobox-Workspace": "another"},
                      json={"action": "trash", "items": [original]})
    assert rejected.status_code == 409
    assert (runtime.root / "a.txt").exists()


def test_task_conflict_returns_busy(drive, monkeypatch):
    import threading
    from cryptobox import service
    c, runtime = drive
    entered = threading.Event()
    release = threading.Event()
    scan = service.scan_and_encrypt

    def blocked(*args, **kwargs):
        entered.set()
        assert release.wait(5)
        return scan(*args, **kwargs)

    monkeypatch.setattr(service, "scan_and_encrypt", blocked)
    try:
        assert c.post("/api/rescan").is_success
        assert entered.wait(3)
        assert c.post("/api/verify").status_code == 409
    finally:
        release.set()
    ready(c)


def test_restore_with_collision_and_missing_parent(drive):
    c, _ = drive
    folder = entries(c)["folder"]
    item = entries(c)["a.txt"]
    op(c, "move", [item], target=folder["id"])
    child = c.get("/api/tree", params={"path_id": folder["id"]}).json()["entries"][0]
    record = op(c, "trash", [child])[0]
    op(c, "rename", [entries(c)["folder"]], name="a.txt")
    request = {"action": "restore", "ids": [record["id"]]}
    assert c.post("/api/trash", json=request).json()["results"][0]["status"] == "error"
    restored = c.post("/api/trash", json={**request, "target": ""}).json()["results"][0]
    assert restored["name"] == "a (1).txt"
    assert c.get("/api/download/" + restored["id"]).content == b"first"


def test_upload_cancel_and_empty_file(drive):
    c, runtime = drive
    key = "b" * 32
    url = "/api/uploads/" + key
    request = dict(id=key, name="empty", size=0, fingerprint=hashlib.sha256(b"").hexdigest())
    assert c.post("/api/uploads", json=request).is_success
    assert c.delete(url).is_success
    assert not (runtime.session.control_dir / "uploads" / key).exists()
    assert c.post("/api/uploads", json=request).is_success
    result = c.post(url + "/finish").json()["result"]
    assert c.delete(url).is_success
    assert c.get("/api/download/" + result["id"]).content == b""


def test_batch_partial_failure_and_restore_file(drive):
    c, runtime = drive
    before = entries(c)
    invalid = {**before["a.txt"], "revision": "outdated"}
    output = op(c, "trash", [invalid, before["folder"]])
    assert [item["status"] for item in output] == ["error", "ok"]
    assert (runtime.root / "a.txt").is_file()
    assert c.get("/api/tree", params={"path_id": path_to_id(Path(".cryptobox"))}).status_code == 400
    response = c.post("/api/trash", json={"action": "purge", "ids": [output[1]["id"]]})
    assert response.json()["results"][0]["status"] == "ok"
    assert not c.get("/api/trash").json()["entries"]
