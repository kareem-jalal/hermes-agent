"""Synthetic command routing: no inference, credentials, or real history."""
from types import SimpleNamespace
from unittest.mock import AsyncMock
import pytest
from acp.schema import TextContentBlock
from acp_adapter.session import SessionManager, SessionState
from acp_adapter.server import HermesACPAgent

@pytest.fixture
def view(tmp_path, monkeypatch):
    manager = SessionManager(agent_factory=lambda: None)
    agent = SimpleNamespace(model="old", provider="synthetic", tools=[])
    state = SessionState(session_id="synthetic", cwd=str(tmp_path), agent=agent, model="old")
    state.source = "cli"
    monkeypatch.setattr(manager, "get_session", lambda sid: state)
    server = HermesACPAgent(session_manager=manager)
    server._conn = SimpleNamespace(session_update=AsyncMock())
    monkeypatch.setattr(server, "_send_usage_update", AsyncMock())
    monkeypatch.setattr(server, "_claim_turn_or_queue", lambda *a: pytest.fail("command reached inference"))
    return server, state

@pytest.mark.parametrize("readonly,busy", [(True, False), (False, True)])
def test_model_does_not_rebuild_readonly_or_busy(view, monkeypatch, readonly, busy):
    server, state = view
    state.read_only, state.is_running = readonly, busy
    monkeypatch.setattr("hermes_cli.model_switch.switch_model", lambda **kw: pytest.fail("validation reached before safety check"))
    monkeypatch.setattr(server.session_manager, "_make_agent", lambda **kw: pytest.fail("rebuilt"))
    with pytest.raises(ValueError, match="read-only|busy"):
        server._switch_model(state, "new")
    assert state.model == "old"

def test_prompt_during_model_change_is_not_redirected_or_silently_queued(view):
    server, state = view
    state.is_running = True
    state.model_changing = True
    # Exercise actual admission, not the fixture's inference tripwire.
    response = HermesACPAgent._claim_turn_or_queue(server, state, state.session_id, "hello", "hello", True)
    assert "model change" in response and "resend" in response
    assert state.queued_prompts == []

@pytest.mark.parametrize("holder_kind", ["flock", "lease"])
def test_shared_model_busy_other_surface(view, tmp_path, monkeypatch, holder_kind):
    from hermes_state import SessionDB
    from agent.session_flock import SessionFlock
    server, state = view
    db = SessionDB(db_path=tmp_path / "busy.db")
    db.create_session(session_id=state.session_id, source="cli")
    server.session_manager._db_instance = db
    server.session_manager.bind_workspace(state.session_id, state.cwd)
    lock = SessionFlock(db.db_path, db._session_turn_lease_key(state.session_id))
    if holder_kind == "flock":
        assert lock.acquire(wait_seconds=0)
    else:
        assert db.acquire_session_turn_lease(state.session_id, "other", wait_seconds=0)
    monkeypatch.setattr("hermes_cli.model_switch.switch_model", lambda **kw: pytest.fail("busy reached validation"))
    try:
        with pytest.raises(ValueError, match="busy"):
            server._switch_model(state, "new")
        assert state.model == "old" and not state.is_running
    finally:
        lock.release()
        db.release_session_turn_lease(state.session_id, "other")
        db.close()

@pytest.mark.asyncio
async def test_tools_are_available_in_readonly_view(view, monkeypatch):
    server, state = view
    state.read_only = True
    monkeypatch.setattr("model_tools.get_tool_definitions", lambda **kw: [{"function": {"name": "synthetic_tool", "description": "test"}}])
    result = await server.prompt([TextContentBlock(type="text", text="/tools")], state.session_id)
    assert result.stop_reason == "end_turn"
    assert "synthetic_tool" in str(server._conn.session_update.call_args_list)

@pytest.mark.parametrize("mode", ["chat_completions", "anthropic_messages", "codex_app_server"])
def test_model_shared_transaction(view, tmp_path, monkeypatch, mode):
    from hermes_state import SessionDB
    import json
    server, state = view
    db = SessionDB(db_path=tmp_path / "synthetic.db")
    db.create_session(session_id=state.session_id, source="cli", model="old", model_config={"origin": "preserve"})
    server.session_manager._db_instance = db
    server.session_manager.bind_workspace(state.session_id, state.cwd)
    before = db.get_session(state.session_id)
    state.agent.session_id = state.session_id
    state.agent._session_db = db
    made = []
    monkeypatch.setattr("hermes_cli.model_switch.switch_model", lambda **kw: SimpleNamespace(success=True, target_provider="synthetic", new_model="new"))
    def make(**kw):
        made.append(kw)
        return SimpleNamespace(model="new", provider="synthetic", api_mode=mode, session_id=kw["session_id"])
    monkeypatch.setattr(server.session_manager, "_make_agent", make)
    monkeypatch.setattr(server.session_manager, "save_session", lambda *a: pytest.fail("must not snapshot shared state"))
    if mode == "codex_app_server":
        with pytest.raises(ValueError, match="full-history"):
            server._switch_model(state, "new")
        assert state.model == "old"
    else:
        assert "Model switched to: new" in server._handle_slash_command("/model new", state)
        assert state.model == "new"
    after = db.get_session(state.session_id)
    assert after["model_config"] == before["model_config"]
    assert after["source"] == "cli" and after["model"] == "old"
    assert not state.is_running
    db.close()

@pytest.mark.asyncio
@pytest.mark.parametrize("cmd", ["reset", "new", "clear", "rewind", "undo", "compress", "compact", "steer", "queue"])
async def test_shared_history_commands_explain_limitation(view, cmd):
    server, state = view
    state.history = [{"role": "user", "content": "keep"}]
    result = await server.prompt([TextContentBlock(type="text", text="/"+cmd)], state.session_id)
    assert result.stop_reason == "end_turn"
    assert "not supported for shared sessions" in str(server._conn.session_update.call_args_list)
    assert state.history == [{"role": "user", "content": "keep"}]


@pytest.mark.asyncio
@pytest.mark.parametrize("command,expected", [("/help", "Available commands"), ("/model", "Current model: old"), ("/version", "Hermes Agent v"), ("/context", "Conversation is empty"), ("/status", "Conversation is empty"), ("/unknown", "Unknown command")])
@pytest.mark.parametrize("source,readonly", [("cli",False),("telegram",False),("acp",False),("cli",True)])
async def test_informational_commands(view, command, expected, source, readonly):
    server, state = view
    state.source, state.read_only = source, readonly
    result = await server.prompt([TextContentBlock(type="text", text=command)], state.session_id)
    assert result.stop_reason == "end_turn"
    updates = server._conn.session_update.call_args_list
    assert any(expected in str(call) for call in updates)
