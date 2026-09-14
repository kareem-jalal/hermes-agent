"""Writable external sessions preserve canonical provenance."""
import pytest
import json
from types import SimpleNamespace
from hermes_state import SessionDB
from acp_adapter.session import SessionManager


def test_bound_external_restore_is_writable_and_refreshes(tmp_path, monkeypatch):
    db = SessionDB(db_path=tmp_path / "state.db")
    db.create_session(session_id="external", source="telegram", model_config={"origin": "keep"})
    db.append_message("external", "user", "first")
    db.append_message("external", "assistant", "answer")
    manager = SessionManager(db=db)
    made = []
    monkeypatch.setattr(manager, "_make_agent", lambda **kw: made.append(kw) or SimpleNamespace(model="test"))
    manager.bind_workspace("external", str(tmp_path))
    state = manager.update_cwd("external", str(tmp_path))
    assert not state.read_only
    assert not made[0].get("read_only")
    db.append_message("external", "user", "later")
    db.append_message("external", "assistant", "latest")
    manager.update_cwd("external", str(tmp_path))
    assert state.history[-1]["content"] == "latest"
    manager.save_session("external")
    row = db.get_session("external")
    assert row["source"] == "telegram"
    meta = json.loads(row["model_config"])
    assert meta["origin"] == "keep" and "cwd" not in meta
    assert meta["acp_execution_binding"]["cwd"] == str(tmp_path)
    other = tmp_path / "other"
    other.mkdir()
    with pytest.raises(ValueError, match="mismatch"):
        manager.update_cwd("external", str(other))
    with pytest.raises(ValueError, match="mismatch"):
        SessionManager(db=db).update_cwd("external", str(other))
    info, = SessionManager(db=db).list_sessions()
    assert info["cwd"] == str(tmp_path) and info["historical_cwd"] is None
    db.close()


@pytest.mark.asyncio
async def test_bound_prompt_appends_via_runner_and_refuses_destructive_slash(tmp_path, monkeypatch):
    from acp_adapter.server import HermesACPAgent
    from acp.schema import TextContentBlock
    from agent.turn_facade_lease import admit_durable_turn_lease, DurableTurnLease
    db = SessionDB(db_path=tmp_path / "state.db")
    db.create_session(session_id="external", source="cli", model_config={"provider": "original"})
    db.append_message("external", "user", "old")
    db.append_message("external", "assistant", "answer")
    monkeypatch.setattr(DurableTurnLease, "build_threads", lambda self: None)
    class Agent:
        model = "synthetic"
        session_id = "external"
        _session_db = db
        _emit_status = lambda *a: None
        def run_conversation(self, user_message, conversation_history, **kw):
            admission = admit_durable_turn_lease(self, session_id=self.session_id,
                relay_turn_id="synthetic", task_context={"platform": "acp"},
                conversation_history=conversation_history)
            try:
                db.append_messages_batch(self.session_id, [
                    {"role": "user", "content": user_message},
                    {"role": "assistant", "content": "written"}],
                    turn_lease_holder=admission.lease.holder)
                return {"messages": db.get_messages_as_conversation(self.session_id), "final_response": "written"}
            finally:
                admission.lease.release()
    manager = SessionManager(db=db, agent_factory=Agent)
    manager.bind_workspace("external", str(tmp_path))
    manager.update_cwd("external", str(tmp_path))
    server = HermesACPAgent(session_manager=manager)
    response = await server.prompt([TextContentBlock(type="text", text="new")], "external")
    assert response.stop_reason == "end_turn"
    assert [m["content"] for m in db.get_messages_as_conversation("external")] == ["old", "answer", "new", "written"]
    assert db.get_session("external")["source"] == "cli"
    response = await server.prompt([TextContentBlock(type="text", text="/clear")], "external")
    assert response.stop_reason == "end_turn"
    assert [m["content"] for m in db.get_messages_as_conversation("external")] == ["old", "answer", "new", "written"]
    db.close()
