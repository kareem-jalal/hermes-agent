"""Release blocker: direct clear bypasses the bound-session snapshot fence."""
import pytest
from hermes_state import SessionDB


def test_clear_messages_refuses_bound_history(tmp_path):
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session('shared', 'telegram', model_config={'acp_execution_binding': {'cwd': str(tmp_path)}})
    db.append_message('shared', 'user', 'synthetic input')
    db.append_message('shared', 'assistant', 'synthetic concurrent answer')
    try:
        with pytest.raises(RuntimeError, match='shared|bound|snapshot'):
            db.clear_messages('shared')
        assert len(db.get_messages('shared')) == 2
        assert db.get_session('shared')['message_count'] == 2
        # Explicit whole-session deletion is a different, authorized operation.
        assert db.delete_session('shared')
        assert db.get_session('shared') is None
        db.create_session('private', 'cli')
        db.append_message('private', 'user', 'private input')
        db.clear_messages('private')
        assert db.get_messages('private') == []
        assert db.get_session('private')['message_count'] == 0
    finally:
        db.close()
