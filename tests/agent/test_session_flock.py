"""Linux cooperative turn exclusion using real spawned processes."""
import multiprocessing as mp
import pytest


def hold(path, sid, ready):
    from agent.session_flock import SessionFlock
    lock = SessionFlock(path, sid)
    assert lock.acquire(wait_seconds=0)
    ready.send(True)
    ready.recv()
    lock.release()


@pytest.mark.linux_only
def test_process_exclusion_independence_and_crash_release(tmp_path):
    from agent.session_flock import SessionFlock
    ctx = mp.get_context("spawn")
    parent, child = ctx.Pipe()
    proc = ctx.Process(target=hold, args=(str(tmp_path / "state.db"), "shared", child))
    proc.start()
    try:
        assert parent.poll(10) and parent.recv()
        same = SessionFlock(tmp_path / "state.db", "shared")
        assert not same.acquire(wait_seconds=0)
        other = SessionFlock(tmp_path / "state.db", "other")
        assert other.acquire(wait_seconds=0)
        other.release()
        proc.kill()
        proc.join(10)
        assert same.acquire(wait_seconds=2)
        same.release()
    finally:
        if proc.is_alive():
            proc.kill()
        proc.join(10)
