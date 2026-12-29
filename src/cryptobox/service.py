from __future__ import annotations

import asyncio
import logging
import math
from collections.abc import Callable
from pathlib import Path

from watchdog.events import FileSystemEvent, FileSystemEventHandler
from watchdog.observers import Observer

from .constants import CONTROL_DIR, TEMP_PREFIX
from .index import VaultIndex
from .errors import CryptoboxError
from .scanner import StatusTracker, scan_and_encrypt, verify_all
from .settings import save_last_root
from .vault import VaultManager, VaultSession

LOGGER = logging.getLogger(__name__)

_MUTATING_EVENT_TYPES = frozenset({"created", "modified", "deleted", "moved"})


class _ChangeHandler(FileSystemEventHandler):
    def __init__(self, root: Path, loop: asyncio.AbstractEventLoop, event: asyncio.Event):
        self.root = root
        self.loop = loop
        self.event = event

    def on_any_event(self, event: FileSystemEvent) -> None:
        # Watchdog also reports read-only lifecycle events such as opened,
        # closed, and closed_no_write. Previewing an encrypted file necessarily
        # opens it, but must not schedule a new vault scan.
        if event.event_type not in _MUTATING_EVENT_TYPES:
            return
        try:
            relative = Path(event.src_path).relative_to(self.root)
        except (ValueError, TypeError):
            return
        if (relative.parts and relative.parts[0] == CONTROL_DIR) or Path(event.src_path).name.startswith(
            TEMP_PREFIX
        ):
            return
        self.loop.call_soon_threadsafe(self.event.set)


class RuntimeState:
    def __init__(self, root: Path, *, settings_path: Path | None = None):
        self.root = root.resolve()
        self.settings_path = settings_path
        self.manager = VaultManager(self.root)
        self.session: VaultSession | None = None
        self.index: VaultIndex | None = None
        self.tracker = StatusTracker()
        self.scan_lock = asyncio.Lock()
        self.locking = False
        self.lock_guard = asyncio.Lock()
        self.maintenance_task: asyncio.Task | None = None
        self.change_event = asyncio.Event()
        self.observer: Observer | None = None
        self.watch_task: asyncio.Task[None] | None = None
        self.active_task: asyncio.Task[dict[str, object]] | None = None
        self.auto_lock_task: asyncio.Task[None] | None = None
        self.auto_lock_deadline: float | None = None
        self.shutdown_event = asyncio.Event()
        self.on_lock: Callable[[], None] | None = None

    @property
    def unlocked(self) -> bool:
        return self.session is not None and self.index is not None

    async def change_root(self, root: Path) -> None:
        await self.lock()
        self.root = root.resolve()
        self.manager = VaultManager(self.root)
        if self.settings_path is not None:
            try:
                await asyncio.to_thread(save_last_root, self.settings_path, self.root)
            except OSError:
                LOGGER.warning("Unable to remember vault directory", exc_info=True)

    def attach_session(self, session: VaultSession) -> None:
        self.cancel_auto_lock()
        self.session = session
        self.index = VaultIndex(session.index_path, session.derive_key(b"index"))
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        self.maintenance_task = loop.create_task(self._maintain_trash(session))

    async def _maintain_trash(self, session: VaultSession) -> None:
        from .file_ops import Trash
        while self.session is session and not self.locking:
            try:
                if (session.control_dir / "trash" / "policy.json").is_file():
                    async with self.scan_lock:
                        if self.session is session and not self.locking:
                            await asyncio.to_thread(Trash(session).clean)
            except Exception:
                LOGGER.exception("Trash maintenance failed")
            await asyncio.sleep(3600)

    def cancel_auto_lock(self) -> None:
        task = self.auto_lock_task
        self.auto_lock_task = None
        self.auto_lock_deadline = None
        if task is not None and task is not asyncio.current_task():
            task.cancel()

    def reset_auto_lock(self, timeout_seconds: float) -> int | None:
        """Start or extend the authoritative inactivity deadline."""
        if not self.unlocked:
            self.cancel_auto_lock()
            return None
        loop = asyncio.get_running_loop()
        self.cancel_auto_lock()
        deadline = loop.time() + timeout_seconds
        self.auto_lock_deadline = deadline
        self.auto_lock_task = asyncio.create_task(self._auto_lock_after(deadline))
        return self.auto_lock_remaining_seconds()

    def ensure_auto_lock(self, timeout_seconds: float) -> int | None:
        if self.unlocked and self.auto_lock_deadline is None:
            return self.reset_auto_lock(timeout_seconds)
        return self.auto_lock_remaining_seconds()

    def auto_lock_remaining_seconds(self) -> int | None:
        if not self.unlocked or self.auto_lock_deadline is None:
            return None
        remaining = self.auto_lock_deadline - asyncio.get_running_loop().time()
        return max(0, math.ceil(remaining))

    async def _auto_lock_after(self, deadline: float) -> None:
        try:
            await asyncio.sleep(max(0, deadline - asyncio.get_running_loop().time()))
        except asyncio.CancelledError:
            return
        if self.auto_lock_deadline != deadline or not self.unlocked:
            return
        self.auto_lock_task = None
        await self.lock()

    def _rebuild_index(self) -> None:
        assert self.session is not None
        index_path = self.session.index_path
        if self.index:
            self.index.close()
        for candidate in (
            index_path,
            Path(f"{index_path}-wal"),
            Path(f"{index_path}-shm"),
        ):
            candidate.unlink(missing_ok=True)
        self.index = VaultIndex(index_path, self.session.derive_key(b"index"))

    async def change_password(self, new_password: str) -> None:
        session = self.session
        if not session or self.locking:
            raise CryptoboxError("保险箱已锁定")
        await self.stop_watcher()
        try:
            async with self.scan_lock:
                if self.session is not session or self.locking:
                    raise CryptoboxError("保险箱已切换或锁定")
                await asyncio.to_thread(self.manager.change_password, session, new_password)
                self._rebuild_index()
        finally:
            if self.session is session and not self.locking:
                self.start_scan()

    async def lock(self) -> None:
        session = self.session
        async with self.lock_guard:
            if session is not self.session:
                return
            self.locking = True
            try:
                await self._finish_lock()
            finally:
                self.locking = False

    async def _finish_lock(self) -> None:
        self.cancel_auto_lock()
        await self.stop_watcher()
        if self.active_task and not self.active_task.done():
            try:
                await self.active_task
            except asyncio.CancelledError:
                pass
            except Exception:
                LOGGER.exception("Active vault operation failed while locking")
        self.active_task = None
        # A scan that completed while we were waiting may have restarted the
        # watcher, so stop it again before closing the index and session.
        await self.stop_watcher()
        async with self.scan_lock:
            if self.maintenance_task:
                self.maintenance_task.cancel()
                self.maintenance_task = None
            self._clear_session()

    def _clear_session(self) -> None:
        if self.index:
            self.index.close()
        if self.session:
            self.session.close()
        self.index = None
        self.session = None
        self.tracker.reset("locked")
        self.tracker.finish("locked")
        if self.on_lock is not None:
            self.on_lock()

    async def _scan(self) -> dict[str, object]:
        if not self.session or not self.index:
            raise RuntimeError("Vault is locked")
        async with self.scan_lock:
            result = await asyncio.to_thread(
                scan_and_encrypt, self.root, self.session, self.index, self.tracker
            )
        if result.get("phase") == "ready":
            await self.start_watcher()
        return result

    def start_scan(self) -> asyncio.Task[dict[str, object]]:
        if self.active_task and not self.active_task.done():
            return self.active_task
        self.active_task = asyncio.create_task(self._scan())
        return self.active_task

    async def _verify(self) -> dict[str, object]:
        if not self.session:
            raise RuntimeError("Vault is locked")
        async with self.scan_lock:
            return await asyncio.to_thread(verify_all, self.root, self.session, self.tracker, True)

    def start_verify(self) -> asyncio.Task[dict[str, object]]:
        if self.active_task and not self.active_task.done():
            return self.active_task
        self.active_task = asyncio.create_task(self._verify())
        return self.active_task

    async def start_watcher(self) -> None:
        if self.observer is not None or not self.unlocked:
            return
        loop = asyncio.get_running_loop()
        handler = _ChangeHandler(self.root, loop, self.change_event)
        self.observer = Observer()
        self.observer.schedule(handler, str(self.root), recursive=True)
        self.observer.start()
        self.watch_task = asyncio.create_task(self._watch_changes())

    async def _watch_changes(self) -> None:
        while True:
            await self.change_event.wait()
            self.change_event.clear()
            await asyncio.sleep(1.25)
            if self.change_event.is_set():
                continue
            try:
                if self.active_task and not self.active_task.done():
                    await asyncio.shield(self.active_task)
                    self.change_event.set()
                    continue
                task = self.start_scan()
                await asyncio.shield(task)
            except asyncio.CancelledError:
                raise
            except Exception:
                LOGGER.exception("Background rescan failed")

    async def stop_watcher(self) -> None:
        if self.watch_task:
            self.watch_task.cancel()
            try:
                await self.watch_task
            except asyncio.CancelledError:
                pass
            self.watch_task = None
        if self.observer:
            self.observer.stop()
            await asyncio.to_thread(self.observer.join, 3)
            self.observer = None

    async def close(self) -> None:
        await self.lock()
