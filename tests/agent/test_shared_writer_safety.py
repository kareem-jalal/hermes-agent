"""Synthetic regression coverage for writers outside turn admission."""
import json
from types import SimpleNamespace
import pytest
from hermes_state import SessionDB


def bound_db(tmp_path):
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session(session_id='shared', source='cli', model_config={
        'acp_execution_binding': {'cwd': str(tmp_path)}})
    db.append_message('shared', 'user', 'old')
    db.append_message('shared', 'assistant', 'answer')
    return db


def test_stale_outer_snapshot_cannot_replace_bound_history(tmp_path):
    db = bound_db(tmp_path)
    stale = db.get_messages_as_conversation('shared')
    db.append_message('shared', 'user', 'new')
    db.append_message('shared', 'assistant', 'latest')
    with pytest.raises(RuntimeError, match='snapshot'):
        db.replace_messages('shared', stale)
    assert [m['content'] for m in db.get_messages('shared')] == ['old', 'answer', 'new', 'latest']
    db.close()


def test_stale_metadata_save_cannot_remove_binding(tmp_path):
    db = bound_db(tmp_path)
    db.update_session_meta('shared', json.dumps({'provider': 'other'}))
    assert db.get_session_model_config_value('shared', 'acp_execution_binding')['cwd'] == str(tmp_path)
    db.patch_session_model_config('shared', {'acp_execution_binding': None})
    assert db.get_session_model_config_value('shared', 'acp_execution_binding')['cwd'] == str(tmp_path)
    db.close()


@pytest.mark.asyncio
async def test_gateway_hygiene_does_not_rewrite_published_child(tmp_path, monkeypatch):
    from gateway.run_turn import GatewayTurnMixin
    from unittest.mock import AsyncMock
    db = bound_db(tmp_path)
    db.create_session(session_id='child', source='cli', parent_session_id='shared',
        model_config={'acp_execution_binding': {'cwd': str(tmp_path)}})
    db.append_message('child', 'user', 'summary')
    db.append_message('child', 'assistant', 'concurrent')
    store = SimpleNamespace(rewrite_transcript=AsyncMock(return_value=False), _save=AsyncMock())
    host = SimpleNamespace(async_session_store=store, _rebind_turn_lease=lambda *a: None,
        _sync_telegram_topic_binding=lambda *a, **kw: None)
    attempt = SimpleNamespace(agent=SimpleNamespace(session_id='child', _session_db=db))
    entry = SimpleNamespace(session_id='shared')
    result = await GatewayTurnMixin._hmwa_hygiene_adopt_transcript(host, attempt,
        [{'role': 'user', 'content': 'summary'}], [{'role': 'user', 'content': 'long original ' * 100}],
        SimpleNamespace(msg_count=1, approx_tokens=500, warn_token_threshold=10000), session_entry=entry, source=None,
        _quick_key='key', run_generation=1)
    store.rewrite_transcript.assert_not_called()
    assert result[0] and entry.session_id == 'child'
    assert db.get_messages('child')[-1]['content'] == 'concurrent'
    db.close()


def _late_cli_close(path, ready, release):
    from agent.session_persistence import SessionPersistenceMixin
    from pathlib import Path
    db = SessionDB(db_path=Path(path))
    stale = db.get_messages_as_conversation('shared')
    ready.set()
    assert release.wait(15)
    class Agent(SessionPersistenceMixin):
        pass
    agent = Agent()
    agent._session_db = db
    agent.session_id = 'shared'
    agent._session_db_created = True
    agent._last_flushed_db_idx = 0
    stale.append({'role': 'user', 'content': 'staged CLI input'})
    assert agent._flush_messages_to_session_db(stale)
    assert agent._flush_messages_to_session_db(stale)
    db.close()


def test_multiprocess_stale_cli_close_preserves_later_turn(tmp_path):
    import multiprocessing
    ctx = multiprocessing.get_context('spawn')
    db = bound_db(tmp_path)
    ready, release = ctx.Event(), ctx.Event()
    process = ctx.Process(target=_late_cli_close, args=(str(db.db_path), ready, release))
    process.start()
    try:
        assert ready.wait(15)
        db.append_message('shared', 'user', 'ACP input')
        db.append_message('shared', 'assistant', 'ACP result')
        release.set()
        process.join(15)
        assert process.exitcode == 0
        assert [m['content'] for m in db.get_messages('shared')] == [
            'old', 'answer', 'ACP input', 'ACP result', 'staged CLI input']
    finally:
        release.set()
        if process.is_alive():
            process.kill()
        process.join(5)
        db.close()
