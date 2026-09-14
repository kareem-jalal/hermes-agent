"""Binding historical handles must protect every existing continuation."""
import json
from types import SimpleNamespace

import pytest
from acp_adapter.session import SessionManager
from agent.turn_facade_lease import DurableTurnLease, admit_durable_turn_lease
from hermes_state import SessionDB


def compress(db, parent, child):
    db.publish_compression_child(parent_session_id=parent, child_session_id=child,
        source="telegram", messages=[{"role": "user", "content": "summary"}],
        require_compression_lease=False)


@pytest.mark.linux_only
@pytest.mark.parametrize("bind_id", ["parent", "child", "tip"])
def test_bind_existing_chain_fences_redirected_answer(tmp_path, monkeypatch, bind_id):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session(session_id="parent", source="telegram", model_config={"origin": "keep"})
        db.append_message("parent", "user", "original")
        compress(db, "parent", "child")
        compress(db, "child", "tip")
        SessionManager(db=db).bind_workspace(bind_id, str(tmp_path))
        monkeypatch.setattr(DurableTurnLease, "build_threads", lambda self: None)
        agent = SimpleNamespace(_session_db=db, session_id="parent", api_mode="anthropic_messages", _emit_status=lambda *a: None)
        admission = admit_durable_turn_lease(agent, session_id="parent", relay_turn_id="test",
            task_context={"platform": "acp"}, conversation_history=[])
        try:
            assert agent.session_id == "tip"
            db.append_message(agent.session_id, "assistant", "new ACP answer", turn_lease_holder=admission.lease.holder)
        finally:
            admission.lease.release()
        for sid in ("parent", "child", "tip"):
            assert db.get_session_model_config_value(sid, "acp_execution_binding")["cwd"] == str(tmp_path)
        with pytest.raises(RuntimeError, match="snapshot replacement refused"):
            db.replace_messages("tip", [{"role": "user", "content": "stale snapshot"}])
        assert db.get_messages_as_conversation("tip")[-1]["content"] == "new ACP answer"
        assert json.loads(db.get_session("parent")["model_config"])["origin"] == "keep"
    finally:
        db.close()


@pytest.mark.linux_only
def test_conflicting_descendant_rolls_back_entire_binding(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session(session_id="parent", source="telegram")
        compress(db, "parent", "child")
        compress(db, "child", "tip")
        db.update_session_meta("tip", json.dumps({"acp_execution_binding": {"cwd": "/other"}}), None)
        with pytest.raises(ValueError, match="mismatch"):
            SessionManager(db=db).bind_workspace("parent", str(tmp_path))
        assert db.get_session_model_config_value("parent", "acp_execution_binding") is None
        assert db.get_session_model_config_value("child", "acp_execution_binding") is None
        assert db.get_session_model_config_value("tip", "acp_execution_binding")["cwd"] == "/other"
    finally:
        db.close()


@pytest.mark.linux_only
def test_binding_protects_alternate_continuations_not_explicit_forks(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session(session_id="parent", source="telegram")
        compress(db, "parent", "child")
        db.create_session(session_id="alternate", source="telegram", parent_session_id="parent")
        for sid, meta in [("branch", {"_branched_from": "parent"}), ("delegate", {"_delegate_from": "parent"})]:
            db.create_session(session_id=sid, source="telegram", parent_session_id="parent", model_config=meta)
        SessionManager(db=db).bind_workspace("child", str(tmp_path))
        for sid in ("parent", "child", "alternate"):
            assert db.get_session_model_config_value(sid, "acp_execution_binding")["cwd"] == str(tmp_path)
        for sid in ("branch", "delegate"):
            assert db.get_session_model_config_value(sid, "acp_execution_binding") is None
    finally:
        db.close()
