"""Smoke-test a versioned standalone binary using only a disposable local vault."""
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import tomllib
from http.cookiejar import CookieJar
from pathlib import Path
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener


def smoke(directory: Path) -> None:
    repo = Path(__file__).resolve().parents[1]
    version = tomllib.loads((repo / "pyproject.toml").read_text("utf-8"))["project"]["version"]
    binary = repo / "dist" / ("cryptobox-" + version + (".exe" if sys.platform == "win32" else ""))
    root = directory / "files"
    root.mkdir()
    (root / "test.txt").write_bytes(b"test")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    base = f"http://127.0.0.1:{port}"
    env = dict(os.environ, HOME=str(directory), LOCALAPPDATA=str(directory),
               XDG_CONFIG_HOME=str(directory), XDG_STATE_HOME=str(directory))
    client = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
    headers = {"Content-Type": "application/json"}

    def call(path, data=None):
        body = json.dumps(data).encode() if data is not None else None
        with client.open(Request(base + path, body, headers), timeout=10) as response:
            return json.load(response)

    log = directory / "startup.log"
    with log.open("wb") as stream:
        proc = subprocess.Popen([str(binary), "--no-open", "--root", str(root), "--port", str(port)],
                                cwd=directory, stdout=stream, stderr=stream, env=env)
    try:
        for _ in range(600):
            if proc.poll() is not None:
                raise RuntimeError(f"Startup failed with return code {proc.returncode}")
            lines = log.read_text("utf-8", errors="replace").splitlines()
            links = [line.split(": ", 1)[1] for line in lines if line.startswith("One-time initialization URL: ")]
            if links and any("Uvicorn running" in line for line in lines):
                break
            time.sleep(.1)
        else:
            raise TimeoutError("Application did not start")
        assert links[0].startswith(base + "/?token=")
        with client.open(links[0], timeout=10) as response:
            assert b"drive.js" in response.read()
        for asset in ["app.js", "drive.js", "drive.css", "preview-host.js"]:
            with client.open(base + "/static/" + asset, timeout=10) as response:
                assert response.read()
        assert call("/api/version")["version"] == version
        headers["X-Cryptobox-CSRF"] = call("/api/auth/status")["csrf"]
        confirmation = call("/api/init/preview")["confirmation"]
        call("/api/init", dict(password="temp", password_confirmation="temp", confirmation=confirmation))
        for _ in range(200):
            if call("/api/status")["operation"]["phase"] == "ready":
                break
            time.sleep(.05)
        entry, = call("/api/tree")["entries"]
        assert entry["encrypted"]
        result = call("/api/files", dict(action="trash", items=[entry]))["results"][0]
        assert result["status"] == "ok"
        restored = call("/api/trash", dict(action="restore", ids=[result["id"]]))["results"][0]
        assert restored["status"] == "ok"
        with client.open(base + "/api/download/" + restored["id"], timeout=10) as response:
            assert response.read() == b"test"
        call("/api/shutdown", {})
        assert proc.wait(20) == 0
        print("Standalone smoke passed:", binary.name)
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(10)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        smoke(Path(tmp))
