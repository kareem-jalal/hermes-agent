"""Cross-source ACP tests: synthetic profile databases only."""
from types import SimpleNamespace
import pytest
from hermes_state import SessionDB
from acp_adapter.session import SessionManager

@pytest.fixture
def store(tmp_path, monkeypatch):
    home = tmp_path / "selected-profile"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    db = SessionDB(db_path=home / "state.db")
    yield db
    db.close()

def seed(db, sid="external", source="cli", meta=None):
    db.create_session(session_id=sid, source=source, model="synthetic-model", model_config=meta or {})
    db.append_message(sid, "user", "Synthetic question")
    db.append_message(sid, "assistant", "Synthetic answer")

def test_discovery_includes_external_sources_in_selected_profile(store, tmp_path):
    for source in ("cli", "telegram", "acp", "gui"):
        seed(store, source, source, {"cwd": str(tmp_path)})
    manager = SessionManager(agent_factory=lambda: pytest.fail("enumeration constructed an agent"))
    assert {s["session_id"] for s in manager.list_sessions()} == {"cli", "telegram", "acp", "gui"}


def test_discovery_is_readonly_even_when_profile_has_no_database(tmp_path, monkeypatch):
    home = tmp_path / "empty-profile"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    manager = SessionManager(agent_factory=lambda: pytest.fail("unexpected agent"))
    assert manager.list_sessions() == []
    assert not (home / "state.db").exists()


@pytest.mark.asyncio
async def test_unknown_cwd_is_discoverable_but_not_standard_importable(store):
    from acp_adapter.server import HermesACPAgent
    seed(store)
    manager = SessionManager(db=store)
    before = store.get_session("external")
    info, = manager.list_sessions()
    assert info["cwd"] is None
    assert manager.list_sessions(cwd="/tmp") == []
    server = HermesACPAgent(session_manager=manager)
    assert (await server.list_sessions()).sessions == []
    assert store.get_session("external") == before


def test_external_restore_binds_before_agent_creation_without_writing_history(store, tmp_path, monkeypatch):
    seed(store, meta={"origin_marker": "keep", "provider": "synthetic"})
    before = store.get_session("external")
    history = store.get_messages_as_conversation("external")
    manager = SessionManager(db=store)
    calls = []
    def make_agent(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(model="synthetic-model")
    monkeypatch.setattr(manager, "_make_agent", make_agent)
    assert manager.get_session("external") is None  # no implicit execution binding
    state = manager.update_cwd("external", str(tmp_path))
    assert state is not None
    assert calls[0]["cwd"] == str(tmp_path)
    assert calls[0]["read_only"] is True
    assert state.history == history
    assert state.source == "cli"
    assert state.read_only is True
    manager.save_session("external")
    assert store.get_session("external") == before
    assert store.get_messages_as_conversation("external") == history

@pytest.mark.parametrize("bad", [None, "", ".", "relative", "/nonexistent-synthetic-cwd"])
def test_external_binding_rejects_invalid_cwd_before_factory(store, bad):
    seed(store)
    manager = SessionManager(db=store, agent_factory=lambda: pytest.fail("invalid cwd reached agent"))
    with pytest.raises(ValueError, match="absolute existing directory"):
        manager.update_cwd("external", bad)

@pytest.mark.asyncio
async def test_external_load_replays_but_refuses_writing_prompts(store, tmp_path, monkeypatch):
    from acp_adapter.server import HermesACPAgent
    from acp.schema import TextContentBlock
    from unittest.mock import AsyncMock
    seed(store)
    manager = SessionManager(db=store, agent_factory=lambda: SimpleNamespace(model="synthetic-model"))
    server = HermesACPAgent(session_manager=manager)
    server._conn = SimpleNamespace(session_update=AsyncMock())
    monkeypatch.setattr(server, "_attach_session_mcp", AsyncMock())
    monkeypatch.setattr(server, "_build_model_state", lambda state: None)
    assert await server.load_session(cwd=str(tmp_path), session_id="external") is not None
    updates = [c.kwargs["update"] for c in server._conn.session_update.call_args_list]
    assert [(u.session_update, u.content.text) for u in updates if hasattr(u, "content")] == [
        ("user_message_chunk", "Synthetic question"), ("agent_message_chunk", "Synthetic answer")]
    monkeypatch.setattr(server, "_handle_slash_command", lambda *a: pytest.fail("read-only slash executed"))
    response = await server.prompt([TextContentBlock(type="text", text="/clear")], "external")
    assert response.stop_reason == "refusal"

@pytest.mark.parametrize("meta, expected", [
    ({"gateway_runtime": {"provider": "nested", "base_url": "https://nested.invalid", "api_mode": "chat_completions"}, "provider": "stale"}, "nested"),
    ({"provider": "top"}, "top"),
])
def test_external_restore_uses_canonical_runtime_provenance(store, tmp_path, monkeypatch, meta, expected):
    seed(store, meta=meta)
    calls = []
    manager = SessionManager(db=store)
    monkeypatch.setattr(manager, "_make_agent", lambda **kw: calls.append(kw) or SimpleNamespace(model="synthetic"))
    assert manager.update_cwd("external", str(tmp_path)) is not None
    assert calls[0]["requested_provider"] == expected

def test_loaded_external_session_cannot_rebind_to_invalid_directory(store, tmp_path):
    seed(store)
    manager = SessionManager(db=store, agent_factory=lambda: SimpleNamespace(model="synthetic"))
    state = manager.update_cwd("external", str(tmp_path))
    with pytest.raises(ValueError, match="absolute existing directory"):
        manager.update_cwd("external", ".")
    assert state.cwd == str(tmp_path)

def test_missing_saved_provider_retries_configured_route_before_constructor(store, tmp_path, monkeypatch):
    seed(store, meta={"provider": "removed", "base_url": "https://stale.invalid", "api_mode": "stale"})
    requests, constructed = [], []
    monkeypatch.setattr("hermes_cli.config.load_config", lambda: {"model": {"provider": "configured", "default": "default-model"}})
    def resolve(requested=None):
        requests.append(requested)
        if requested == "removed":
            raise ValueError("synthetic removed provider")
        return {"provider": "configured", "base_url": "https://current.invalid", "api_mode": "chat_completions"}
    monkeypatch.setattr("hermes_cli.runtime_provider.resolve_runtime_provider", resolve)
    monkeypatch.setattr("hermes_cli.mcp_startup.ensure_mcp_discovery_before_agent_build", lambda **kw: None)
    def construct(**kw):
        constructed.append(kw)
        return SimpleNamespace(model=kw["model"])
    monkeypatch.setattr("run_agent.AIAgent", construct)
    state = SessionManager(db=store).update_cwd("external", str(tmp_path))
    assert state is not None
    assert requests == ["removed", "configured"]
    assert constructed[0]["provider"] == "configured"
    assert constructed[0]["base_url"] == "https://current.invalid"
    assert constructed[0]["api_mode"] == "chat_completions"
    assert constructed[0]["session_db"] is None

@pytest.mark.asyncio
async def test_external_view_never_attaches_editor_tools_or_switches_model(store, tmp_path, monkeypatch):
    from acp_adapter.server import HermesACPAgent
    seed(store)
    manager = SessionManager(db=store, agent_factory=lambda: SimpleNamespace(model="synthetic"))
    state = manager.update_cwd("external", str(tmp_path))
    server = HermesACPAgent(session_manager=manager)
    monkeypatch.setattr(server, "_register_session_mcp_servers", lambda *a: pytest.fail("external tools attached"))
    monkeypatch.setattr(server, "_switch_model", lambda *a, **kw: pytest.fail("external model switched"))
    await server._attach_session_mcp(state, [], "synthetic")
    assert await server.set_session_model("other", "external") is None

def test_discovery_keeps_source_and_historical_cwd_separate_from_editor_binding(store, tmp_path):
    seed(store)
    manager = SessionManager(db=store, agent_factory=lambda: SimpleNamespace(model="synthetic"))
    manager.update_cwd("external", str(tmp_path))
    info, = manager.list_sessions()
    assert info["source"] == "cli"
    assert info["historical_cwd"] is None
    assert info["cwd"] == str(tmp_path)
