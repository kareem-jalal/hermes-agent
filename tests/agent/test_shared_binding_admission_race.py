"""Admission must validate the destination after exclusion, not a stale parent."""
from types import SimpleNamespace
import pytest
from hermes_state import SessionDB
from agent.turn_facade_lease import admit_durable_turn_lease, DurableTurnLease


@pytest.mark.linux_only
def test_native_runtime_refused_when_binding_appears_during_admission(tmp_path, monkeypatch):
    from agent.session_flock import SessionFlock
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session(session_id="parent", source="telegram")
        acquire = SessionFlock.acquire
        def race(lock, **kw):
            # Another binder completed after the pre-lock probe, before acquisition.
            db.bind_acp_execution_lineage("parent", str(tmp_path))
            db.publish_compression_child(parent_session_id="parent", child_session_id="child", source="telegram",
                messages=[{"role": "user", "content": "summary"}], require_compression_lease=False)
            return acquire(lock, **kw)
        monkeypatch.setattr(SessionFlock, "acquire", race)
        monkeypatch.setattr(DurableTurnLease, "build_threads", lambda self: None)
        agent = SimpleNamespace(_session_db=db, session_id="parent", api_mode="codex_app_server", _emit_status=lambda *a: None)
        with pytest.raises(ValueError, match="replay"):
            admission = admit_durable_turn_lease(agent, session_id="parent", relay_turn_id="test",
                task_context={"platform": "acp"}, conversation_history=[])
            admission.lease.release()
        monkeypatch.setattr(SessionFlock, "acquire", acquire)
        lock = SessionFlock(db.db_path, "parent")
        assert lock.acquire()
        lock.release()
    finally:
        db.close()


@pytest.mark.linux_only
def test_bound_handle_refuses_unbound_noncompression_redirect(tmp_path, monkeypatch):
    from acp_adapter.session import SessionManager
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session(session_id="parent", source="telegram")
        SessionManager(db=db).bind_workspace("parent", str(tmp_path))
        db.create_session(session_id="continuation", source="telegram", parent_session_id="parent")
        db.append_message("continuation", "user", "new")
        monkeypatch.setattr(DurableTurnLease, "build_threads", lambda self: None)
        agent = SimpleNamespace(_session_db=db, session_id="parent", api_mode="anthropic_messages", _emit_status=lambda *a: None)
        with pytest.raises(ValueError, match="binding"):
            admission = admit_durable_turn_lease(agent, session_id="parent", relay_turn_id="test",
                task_context={"platform": "acp"}, conversation_history=[])
            admission.lease.release()
    finally:
        db.close()
