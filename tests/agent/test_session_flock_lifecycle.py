"""Completed turn handles must not accumulate in CPython's at-fork registry."""
import gc
import weakref
import pytest
from agent.session_flock import SessionFlock


@pytest.mark.linux_only
def test_released_turn_handles_are_collectible(tmp_path):
    refs = []
    for _ in range(200):
        lock = SessionFlock(tmp_path / "state.db", "session")
        assert lock.acquire()
        lock.release()
        refs.append(weakref.ref(lock))
    del lock
    gc.collect()
    assert all(ref() is None for ref in refs)
