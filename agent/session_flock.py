"""Cooperative local-filesystem turn locks; never unlink a lock inode."""
import hashlib
import os
from pathlib import Path
import time
import weakref


# CPython retains callbacks forever. Register once, never a bound turn method.
_handles = weakref.WeakSet()


def _close_forked_handles():
    for handle in list(_handles):
        handle._close_in_child()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_close_forked_handles)


class SessionFlock:
    """One handle per turn. Recursive acquisition is rejected, not silently shared.

    DB realpath namespaces profiles, lineage ID namespaces conversations. On Linux
    the kernel releases exclusion on crash. Spawned/exec children cannot inherit
    the descriptor; a fork-only child closes its copy without unlocking the parent.
    """

    def __init__(self, db_path, session_id):
        self.path = Path(str(Path(db_path).resolve()) + ".turn-locks") / hashlib.sha256(
            session_id.encode("utf-8")
        ).hexdigest()
        self.fd = None
        _handles.add(self)

    def _close_in_child(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

    def acquire(self, *, wait_seconds=0, should_abort=None, on_wait=None):
        import fcntl
        if self.fd is not None:
            raise RuntimeError("Turn lock is not reentrant")
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_CLOEXEC | os.O_NOFOLLOW, 0o600)
        started = time.monotonic()
        deadline = started + max(0, wait_seconds)
        try:
            while True:
                if should_abort and should_abort():
                    return False
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    self.fd = fd
                    fd = None
                    return True
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        return False
                    if on_wait:
                        on_wait(time.monotonic() - started)
                    time.sleep(min(0.1, max(0, deadline - time.monotonic())))
        finally:
            if fd is not None:
                os.close(fd)

    def release(self):
        import fcntl
        if self.fd is not None:
            fd, self.fd = self.fd, None
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)
