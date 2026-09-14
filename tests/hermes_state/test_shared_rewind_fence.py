"""Shared rewind must pin the active history it intends to remove."""
import pytest
from hermes_state import SessionDB


def test_shared_rewind_requires_compare_and_swap(tmp_path):
    db = SessionDB(db_path=tmp_path / 'state.db')
    try:
        db.create_session('shared', 'telegram', model_config={'acp_execution_binding': {'cwd': str(tmp_path)}})
        db.append_message('shared', 'user', 'question')
        ids = db.get_active_message_ids('shared')
        db.append_message('shared', 'assistant', 'later answer')
        with pytest.raises(RuntimeError, match='shared|bound|snapshot'):
            db.rewind_to_message('shared', ids[0])
        with pytest.raises(RuntimeError, match='changed'):
            db.rewind_to_message('shared', ids[0], expected_active_ids=ids)
        current = db.get_active_message_ids('shared')
        assert len(current) == 2
        db.rewind_to_message('shared', ids[0], expected_active_ids=current)
        assert db.get_active_message_ids('shared') == []
        assert len(db.get_messages('shared', include_inactive=True)) == 2
    finally:
        db.close()
