"""Authenticated file management endpoints for the existing FastAPI host."""
from __future__ import annotations

import asyncio
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from .errors import CryptoboxError
from .file_ops import Trash, batch
from .service import RuntimeState
from .uploads import PART, Uploads
from .vault import _atomic_json


class Selection(BaseModel):
    id: str
    revision: str


class FileChange(BaseModel):
    action: Literal["mkdir", "rename", "move", "copy", "trash"]
    items: list[Selection] = Field(default_factory=list, max_length=5000)
    target: str = ""
    name: str = ""


class TrashChange(BaseModel):
    action: Literal["restore", "purge", "policy"]
    ids: list[str] = Field(default_factory=list, max_length=5000)
    target: str | None = None
    days: Literal[0, 7, 30, 90] | None = None


class StartUpload(BaseModel):
    id: str
    target: str = ""
    name: str
    size: int = Field(ge=0, le=2**43)
    fingerprint: str = Field(pattern="^[a-f0-9]{64}$")


def management_routes(runtime: RuntimeState, require_session, require_csrf) -> APIRouter:
    router = APIRouter(prefix="/api", dependencies=[Depends(require_session)])
    write = [Depends(require_csrf)]

    async def run(action, *, refresh=False, expected=None):
        session = runtime.session
        if session is None or runtime.locking or (expected is not None and expected is not session):
            raise HTTPException(423, "请先解锁当前保险箱")
        async with runtime.scan_lock:
            if session is not runtime.session or runtime.locking:
                raise HTTPException(423, "保险箱已锁定或切换")
            task = asyncio.create_task(asyncio.to_thread(action, session))
            try:
                return await asyncio.shield(task)
            except asyncio.CancelledError:
                # Do not release the lock while a disconnected client's worker is committing.
                await task
                raise
            except (CryptoboxError, ValueError, OSError) as exc:
                raise HTTPException(409, str(exc)) from exc
            finally:
                if refresh and not runtime.locking:
                    if runtime.active_task and not runtime.active_task.done():
                        runtime.change_event.set()
                    else:
                        runtime.start_scan()

    @router.post("/files", dependencies=write)
    async def change(payload: FileChange):
        items = [i.model_dump() for i in payload.items]
        if payload.action == "mkdir":
            items = [{"id": ""}]
        if not items or (payload.action == "rename" and len(items) != 1):
            raise HTTPException(422, "请选择要操作的项目")
        results = await run(lambda s: batch(s, payload.action, items, payload.target, payload.name), refresh=True)
        return {"results": results}

    @router.get("/trash")
    async def list_trash():
        return await run(lambda s: Trash(s).listing())

    @router.post("/trash", dependencies=write)
    async def change_trash(payload: TrashChange):
        def execute(session):
            trash = Trash(session)
            if payload.action == "policy":
                if payload.days is None:
                    raise ValueError("请选择保留时间")
                _atomic_json(trash.policy, {"days": payload.days})
                return trash.clean()
            results = []
            for key in dict.fromkeys(payload.ids):
                try:
                    entry = trash.remove(key, restore=payload.action == "restore", target=payload.target)
                    results.append({"source": key, "status": "ok", **entry})
                except (OSError, CryptoboxError, ValueError) as exc:
                    results.append({"source": key, "status": "error", "error": str(exc)})
            return {"results": results}
        return await run(execute, refresh=payload.action == "restore")

    @router.get("/uploads")
    async def list_uploads():
        return await run(lambda s: {"tasks": Uploads(s).listing(), "part_size": PART})

    @router.post("/uploads", dependencies=write)
    async def start(payload: StartUpload):
        return await run(lambda s: Uploads(s).start(
            payload.id, payload.name, payload.target, payload.size, payload.fingerprint))

    @router.put("/uploads/{key}", dependencies=write)
    async def part(key: str, request: Request, offset: int):
        expected = runtime.session
        if expected is None or offset < 0:
            raise HTTPException(409, "请检查上传任务")
        data = bytearray()
        async for block in request.stream():
            if len(data) + len(block) > PART:
                raise HTTPException(413, "分片过大")
            data.extend(block)
        require_session(request)
        return await run(lambda s: Uploads(s).accept(key, offset, bytes(data)), expected=expected)

    @router.post("/uploads/{key}/finish", dependencies=write)
    async def finish(key: str):
        return await run(lambda s: Uploads(s).finish(key, lambda: runtime.locking), refresh=True)

    @router.delete("/uploads/{key}", dependencies=write)
    async def cancel(key: str):
        await run(lambda s: Uploads(s).cancel(key))
        return {"cancelled": True}

    return router
