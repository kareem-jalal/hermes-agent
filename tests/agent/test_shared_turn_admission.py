"""Real SessionDB admission must refresh even without a contention wait."""
from types import SimpleNamespace
import pytest
from hermes_state import SessionDB
from agent.turn_facade_lease import admit_durable_turn_lease, DurableTurnLease


@pytest.mark.linux_only
def test_immediate_admission_reloads_latest_under_flock(tmp_path, monkeypatch):
    from agent.session_flock import SessionFlock
    db = SessionDB(db_path=tmp_path / "state.db")
    db.create_session(session_id="s", source="cli")
    db.append_message("s", "user", "new durable question")
    db.append_message("s", "assistant", "new durable answer")
    monkeypatch.setattr(DurableTurnLease, "build_threads", lambda self: None)
    agent = SimpleNamespace(_session_db=db, session_id="s", _emit_status=lambda *a: None)
    admission = admit_durable_turn_lease(agent, session_id="s", relay_turn_id="test",
        task_context={"platform": "acp"}, conversation_history=[])
    try:
        assert [m["content"] for m in admission.conversation_history] == ["new durable question", "new durable answer"]
        contender = SessionFlock(db.db_path, "s")
        assert not contender.acquire(wait_seconds=0)
    finally:
        admission.lease.release()
        db.close()
    assert contender.acquire(wait_seconds=0)
    contender.release()


@pytest.mark.linux_only
def test_lock_reentrance_and_cancel_are_fail_closed(tmp_path):
    from agent.session_flock import SessionFlock
    lock = SessionFlock(tmp_path / "state.db", "s")
    assert not lock.acquire(should_abort=lambda: True)
    assert lock.acquire()
    with pytest.raises(RuntimeError, match="not reentrant"):
        lock.acquire()
    other = SessionFlock(tmp_path / "state.db", "s")
    assert not other.acquire(should_abort=lambda: True, wait_seconds=10)
    lock.release()
    lock.release()
    assert other.acquire()
    other.release()


@pytest.mark.parametrize('mode', ['codex_app_server', 'copilot_acp', 'browser'])
def test_shared_session_refuses_non_replayable_native_runtime(tmp_path, mode, monkeypatch):
    monkeypatch.setattr(DurableTurnLease, 'build_threads', lambda self: None)
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session(session_id='s', source='cli', model_config={
        'acp_execution_binding': {'cwd': str(tmp_path)}})
    agent = SimpleNamespace(_session_db=db, session_id='s', api_mode=mode, _emit_status=lambda *a: None)
    try:
        with pytest.raises(ValueError, match='replay'):
            admission = admit_durable_turn_lease(agent, session_id='s', relay_turn_id='native',
                task_context={'platform': 'cli'}, conversation_history=[])
            if admission.lease:
                admission.lease.release()
    finally:
        db.close()

