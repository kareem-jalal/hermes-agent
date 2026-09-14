"""Recorded workspace discovery uses real, synthetic profile DB columns."""
import pytest
from hermes_state import SessionDB
from acp_adapter.session import SessionManager


@pytest.fixture
def db(tmp_path, monkeypatch):
    home = tmp_path / "profile"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    store = SessionDB(db_path=home / "state.db")
    yield store
    store.close()


def seed(db, sid, cwd=None, meta=None, **kwargs):
    db.create_session(session_id=sid, source="cli", cwd=cwd,
                      model_config=meta or {}, **kwargs)
    db.append_message(sid, "user", "synthetic history")


@pytest.mark.asyncio
async def test_recorded_column_is_importable_without_granting_write_consent(db, tmp_path):
    from acp_adapter.server import HermesACPAgent
    seed(db, "old", str(tmp_path))
    before = db.get_session("old")
    history = db.get_messages_as_conversation("old")
    manager = SessionManager(agent_factory=lambda: pytest.fail("listing built an agent"))
    info, = manager.list_sessions()
    assert info["cwd"] == str(tmp_path)
    assert info["historical_cwd"] == str(tmp_path)
    assert info["source"] == "cli"
    assert [s.session_id for s in (await HermesACPAgent(session_manager=manager).list_sessions()).sessions] == ["old"]
    assert manager.get_session("old") is None
    assert db.get_session("old") == before
    assert db.get_messages_as_conversation("old") == history


@pytest.mark.parametrize("bad", [None, "", ".", "relative", "/missing-synthetic-workstation", 42])
def test_unusable_metadata_falls_back_to_existing_column(db, tmp_path, bad):
    seed(db, "old", str(tmp_path), {"cwd": bad})
    info, = SessionManager(db=db).list_sessions()
    assert info["cwd"] == str(tmp_path)


@pytest.mark.parametrize("bad", [None, "", ".", "relative", "/missing-synthetic-workstation"])
def test_unusable_recorded_column_never_invents_workspace(db, bad):
    seed(db, "old", bad)
    info, = SessionManager(db=db).list_sessions()
    assert info["cwd"] is None


def test_invalid_explicit_binding_does_not_fall_back_to_history(db, tmp_path):
    seed(db, "old", str(tmp_path), {"acp_execution_binding": {"cwd": "/missing-synthetic-binding"}})
    info, = SessionManager(db=db).list_sessions()
    assert info["cwd"] is None


def test_precedence_binding_then_metadata_then_column(db, tmp_path):
    paths = [tmp_path / name for name in ("bound", "meta", "column")]
    for path in paths:
        path.mkdir()
    bound, meta, column = map(str, paths)
    seed(db, "bound", column, {"cwd": meta, "acp_execution_binding": {"cwd": bound}})
    seed(db, "meta", column, {"cwd": meta})
    rows = {s["session_id"]: s for s in SessionManager(db=db).list_sessions()}
    assert rows["bound"]["cwd"] == bound
    assert rows["bound"]["historical_cwd"] == meta
    assert rows["meta"]["cwd"] == meta
    assert [s["session_id"] for s in SessionManager(db=db).list_sessions(cwd=bound)] == ["bound"]


def test_profile_isolation_and_compression_tip_column(db, tmp_path):
    seed(db, "root", str(tmp_path))
    db.publish_compression_child(parent_session_id="root", child_session_id="tip",
        source="cli", messages=[{"role": "user", "content": "synthetic summary"}],
        require_compression_lease=False)
    other = SessionDB(db_path=tmp_path / "other-profile" / "state.db")
    try:
        seed(other, "other", str(tmp_path))
        rows = SessionManager().list_sessions()
        assert len(rows) == 1
        assert rows[0]["session_id"] == "tip"
        assert rows[0]["cwd"] == str(tmp_path)
    finally:
        other.close()


@pytest.mark.asyncio
async def test_readonly_prompt_explains_explicit_workspace_consent(db, tmp_path):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from acp_adapter.server import HermesACPAgent
    from acp.schema import TextContentBlock
    seed(db, "old", str(tmp_path))
    manager = SessionManager(db=db, agent_factory=lambda: SimpleNamespace(model="synthetic"))
    state = manager.update_cwd("old", str(tmp_path))
    assert state.read_only
    server = HermesACPAgent(session_manager=manager)
    server._conn = SimpleNamespace(session_update=AsyncMock())
    before = db.get_messages_as_conversation("old")
    result = await server.prompt([TextContentBlock(type="text", text="continue")], "old")
    assert result.stop_reason == "refusal"
    server._conn.session_update.assert_awaited_once()
    update = server._conn.session_update.call_args.kwargs["update"]
    assert "read-only" in update.content.text
    assert "SessionManager.bind_workspace(session_id, cwd)" in update.content.text
    assert db.get_messages_as_conversation("old") == before
