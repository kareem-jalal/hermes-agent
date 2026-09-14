"""Explicit refresh resolves compression without changing the public handle."""
from types import SimpleNamespace
import pytest
from hermes_state import SessionDB
from acp_adapter.session import SessionManager


@pytest.mark.linux_only
@pytest.mark.parametrize("fresh", [False, True])
def test_external_refresh_original_handle_reads_latest_tip(tmp_path, fresh):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session(session_id="parent", source="telegram", model_config={"origin": "keep"})
        db.append_message("parent", "user", "original")
        manager = SessionManager(db=db, agent_factory=lambda: SimpleNamespace(model="test"))
        manager.bind_workspace("parent", str(tmp_path))
        manager.update_cwd("parent", str(tmp_path))
        for parent, child in [("parent", "child"), ("child", "tip")]:
            db.publish_compression_child(parent_session_id=parent, child_session_id=child,
                source="telegram", messages=[{"role": "user", "content": "summary"},
                    {"role": "assistant", "content": child + " answer"}], require_compression_lease=False)
        if fresh:
            manager = SessionManager(db=db, agent_factory=lambda: SimpleNamespace(model="test"))
        state = manager.update_cwd("parent", str(tmp_path))
        assert state.history[-1]["content"] == "tip answer"
        assert state.session_id == "parent" and state.source == "telegram"
        assert state.agent.session_id == "tip"
        manager.save_session("parent")
        assert db.get_messages_as_conversation("parent")[0]["content"] == "original"
    finally:
        db.close()


@pytest.mark.linux_only
def test_refresh_retries_publication_between_head_and_history(tmp_path, monkeypatch):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session(session_id="parent", source="telegram")
        db.append_message("parent", "user", "original")
        manager = SessionManager(db=db, agent_factory=lambda: SimpleNamespace(model="test"))
        manager.bind_workspace("parent", str(tmp_path))
        manager.update_cwd("parent", str(tmp_path))
        read = db.get_messages_as_conversation
        def interleave(sid, **kwargs):
            history = read(sid, **kwargs)
            if sid == "parent":
                db.publish_compression_child(parent_session_id="parent", child_session_id="child", source="telegram",
                    messages=[{"role": "user", "content": "summary"}], require_compression_lease=False)
                monkeypatch.setattr(db, "get_messages_as_conversation", read)
            return history
        monkeypatch.setattr(db, "get_messages_as_conversation", interleave)
        state = manager.update_cwd("parent", str(tmp_path))
        assert state.agent.session_id == "child"
        assert state.history[0]["content"] == "summary"
    finally:
        db.close()
