"""Opt-in Room adapter for the Hermes plugin SDK."""

import atexit
import json
import os
import re
import shutil
import subprocess
import threading
from pathlib import Path


def room_binary():
    candidate = os.environ.get("ROOM_BIN") or shutil.which("room")
    if not candidate:
        candidate = Path(__file__).resolve().parents[3] / "bin" / "room.mjs"
    path = Path(candidate)
    if not path.is_absolute() or path.name.lower() not in ("room", "room.mjs"):
        raise ValueError("Set ROOM_BIN to the absolute path of the Room executable.")
    if not path.is_file() or any("claude-code" == part.lower() for part in path.resolve().parts):
        raise ValueError("Room executable unavailable.")
    if path.resolve().name.lower() not in ("room", "room.mjs"):
        raise ValueError("Unexpected Room executable.")
    return str(path)


class Receiver:
    def __init__(self, ctx):
        self.ctx = ctx
        self.lock = threading.RLock()
        self.routes = {}
        self.pending = {}
        self.child = None
        self.reader = None

    def post(self, frame):
        if self.child is not None and self.child.poll() is None:
            try:
                self.child.stdin.write(json.dumps(frame) + "\n")
                self.child.stdin.flush()
                return True
            except OSError:
                return False
        return False

    def listen(self, child):
        try:
            for line in child.stdout:
                frame = json.loads(line)
                with self.lock:
                    route = self.routes.get(frame["id"]) if self.child is child else None
                    if frame.get("op") == "observed":
                        ready = self.pending.get(frame["id"])
                        if ready is not None and route is not None:
                            ready.set()
                        continue
                queued = False
                if route is not None:
                    try:
                        queued = self.ctx.inject_message(frame["text"], role="agent", session_key=route) is True
                    except Exception:
                        # The host may have accepted it before reporting an error.
                        queued = False
                with self.lock:
                    if self.child is child:
                        self.post({"op": "result", "id": frame["id"], "message": frame["message"], "queued": queued})
        except (OSError, ValueError, KeyError, TypeError):
            pass
        finally:
            with self.lock:
                if self.child is child:
                    self.child = None
                    self.routes.clear()
                    waiters = list(self.pending.values())
                    self.pending.clear()
                    for event in waiters:
                        event.set()
            try:
                child.stdin.close()
            except OSError:
                pass
            child.stdout.close()
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()

    def command(self, raw_args, *, session_id="", session_key="", platform="", **_):
        if platform not in ("local", "cli", "tui", "desktop"):
            return "Run /room in the local Hermes conversation to enroll."
        if not isinstance(session_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9:_-]{0,255}", session_id):
            return "Hermes has not supplied the conversation ID."
        command = (raw_args or "").strip()
        if command == "leave":
            self.forget(session_id)
            return "Room reception disabled for this Hermes conversation."
        if command != "join":
            return "Use /room join or /room leave."
        if not isinstance(session_key, str) or not session_key.strip():
            return "The host has not provided an exact route for this conversation."
        try:
            binary = room_binary()
        except ValueError as err:
            return str(err)
        with self.lock:
            if self.child is None or self.child.poll() is not None:
                self.routes.clear()
                self.pending.clear()
                try:
                    self.child = subprocess.Popen(
                        [binary, "_hermes-mailbox"], stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
                        env={**os.environ, "ROOM_HERMES_PARENT_PID": str(os.getpid())},
                        encoding="utf-8", bufsize=1,
                    )
                except OSError:
                    return "Room could not start. Check ROOM_BIN and the local Room installation."
                self.reader = threading.Thread(target=self.listen, args=(self.child,), daemon=True)
                self.reader.start()
            self.routes[session_id] = session_key
            ready = threading.Event()
            self.pending[session_id] = ready
            posted = self.post({"op": "observe", "id": session_id})
        ok = posted and ready.wait(timeout=8)
        with self.lock:
            enrolled = ok and session_id in self.routes and self.pending.get(session_id) is ready
        if not enrolled:
            self.forget(session_id, expected=ready)
            return "Room could not confirm enrollment. Check ROOM_BIN and the local Room installation."
        return "Room address: hermes:" + session_id

    def forget(self, session_id="", old_session_id="", deleted_ids=None, *, expected=None, **_):
        ids = {session_id, old_session_id, *(deleted_ids or [])}
        with self.lock:
            if expected is not None and self.pending.get(session_id) is not expected:
                return
            for sid in ids:
                if self.routes.pop(sid, None) is not None:
                    self.pending.pop(sid, None)
                    self.post({"op": "forget", "id": sid})
            empty = not self.routes
        if empty:
            self.close(only_empty=True)

    def close(self, only_empty=False):
        with self.lock:
            if only_empty and self.routes:
                return
            child, self.child = self.child, None
            reader, self.reader = self.reader, None
            self.routes.clear()
            self.pending.clear()
            if child is not None:
                try:
                    child.stdin.close()
                except OSError:
                    pass
        if child is not None:
            try:
                child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        if reader is not None and reader is not threading.current_thread():
            reader.join(timeout=3)


def register(ctx):
    receiver = Receiver(ctx)
    ctx.register_command("room", handler=receiver.command, description="Join or leave Room in this session")
    ctx.register_hook("on_session_reset", receiver.forget)
    ctx.register_hook("on_session_delete", receiver.forget)
    atexit.register(receiver.close)
