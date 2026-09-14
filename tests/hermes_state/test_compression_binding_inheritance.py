"""Compression must retain explicit execution authority, not stale runtime metadata."""
import pytest
from hermes_state import SessionDB


@pytest.mark.parametrize('publication', ['atomic', 'repair'])
def test_compression_inherits_binding_and_snapshot_fence(tmp_path, publication):
    db = SessionDB(db_path=tmp_path / 'state.db')
    binding = {'cwd': str(tmp_path), 'backend': 'local'}
    db.create_session('parent', 'telegram', model_config={'acp_execution_binding': binding})
    db.append_message('parent', 'user', 'original')
    if publication == 'atomic':
        db.publish_compression_child(parent_session_id='parent', child_session_id='child',
            source='telegram', messages=[{'role': 'user', 'content': 'summary'}],
            model_config={'provider': 'synthetic'}, require_compression_lease=False)
    else:
        db.end_session('parent', 'compression')
        db.create_session('child', 'telegram', parent_session_id='parent',
            model_config={'provider': 'synthetic'})
        db.append_message('child', 'user', 'summary')
    try:
        assert db.get_session_model_config_value('child', 'acp_execution_binding') == binding
        db.append_message('child', 'assistant', 'concurrent ACP answer')
        with pytest.raises(RuntimeError, match='snapshot'):
            db.replace_messages('child', [{'role': 'user', 'content': 'stale summary'}])
        assert db.get_messages('child')[-1]['content'] == 'concurrent ACP answer'
    finally:
        db.close()
