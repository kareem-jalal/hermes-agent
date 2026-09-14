"""Spawned stale gateway compaction must not hide an admitted ACP answer."""
import multiprocessing
from pathlib import Path
import pytest
from hermes_state import SessionDB


def _compress(path, ready, release):
    db = SessionDB(db_path=Path(path))
    watermark = db.get_active_message_watermark('shared')
    ready.set()
    assert release.wait(15)
    db.archive_and_compact('shared', [{'role': 'user', 'content': 'summary'}], watermark=watermark)
    db.close()


@pytest.mark.linux_only
def test_spawned_gateway_compaction_preserves_admitted_acp_tail(tmp_path, monkeypatch):
    from agent.turn_facade_lease import DurableTurnLease
    monkeypatch.setattr(DurableTurnLease, 'build_threads', lambda self: None)
    from types import SimpleNamespace
    from agent.turn_facade_lease import admit_durable_turn_lease
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session('shared', 'telegram', model_config={'acp_execution_binding': {'cwd': str(tmp_path)}})
    db.append_message('shared', 'user', 'old')
    db.append_message('shared', 'assistant', 'old answer')
    ctx = multiprocessing.get_context('spawn')
    ready, release = ctx.Event(), ctx.Event()
    worker = ctx.Process(target=_compress, args=(str(db.db_path), ready, release))
    worker.start()
    try:
        assert ready.wait(15)
        agent = SimpleNamespace(_session_db=db, session_id='shared', api_mode='anthropic_messages', _emit_status=lambda *a: None)
        admission = admit_durable_turn_lease(agent, session_id='shared', relay_turn_id='synthetic',
            task_context={'platform': 'acp'}, conversation_history=[])
        try:
            db.append_messages_batch('shared', [{'role':'user','content':'ACP input'},
                {'role':'assistant','content':'ACP answer'}], turn_lease_holder=admission.lease.holder)
        finally:
            admission.lease.release()
        release.set()
        worker.join(15)
        assert worker.exitcode == 0
        assert [m['content'] for m in db.get_messages('shared')] == ['summary', 'ACP input', 'ACP answer']
        assert db.get_session_model_config_value('shared', 'acp_execution_binding')['cwd'] == str(tmp_path)
    finally:
        release.set()
        if worker.is_alive(): worker.kill()
        worker.join(5)
        db.close()


def test_unwatermarked_shared_compaction_cannot_hide_later_history(tmp_path):
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session('shared', 'telegram', model_config={'acp_execution_binding': {'cwd': str(tmp_path)}})
    db.append_message('shared', 'user', 'old')
    db.append_message('shared', 'assistant', 'later ACP answer')
    try:
        with pytest.raises(RuntimeError, match='watermark'):
            db.archive_and_compact('shared', [{'role':'user','content':'stale summary'}])
        assert db.get_messages('shared')[-1]['content'] == 'later ACP answer'
    finally:
        db.close()
