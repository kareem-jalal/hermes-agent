"""Fail closed on non-replayable runtimes / unvalidated execution namespaces."""
import pytest
from types import SimpleNamespace
from acp_adapter.session import SessionManager
from hermes_state import SessionDB


@pytest.mark.parametrize('backend', ['ssh', 'docker', 'modal'])
def test_external_binding_refuses_remote_backend(tmp_path, monkeypatch, backend):
    from hermes_cli import config
    monkeypatch.setattr(config, 'load_config', lambda: {'terminal': {'backend': backend}})
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session(session_id='external', source='cli')
    manager = SessionManager(db=db)
    with pytest.raises(ValueError, match='local'):
        manager.bind_workspace('external', str(tmp_path))
    assert db.get_session_model_config_value('external', 'acp_execution_binding') is None
    db.close()


def test_restored_binding_rechecks_backend_before_agent_creation(tmp_path, monkeypatch):
    from hermes_cli import config
    monkeypatch.setattr(config, 'load_config', lambda: {'terminal': {'backend': 'ssh'}})
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session(session_id='external', source='cli', model_config={
        'acp_execution_binding': {'cwd': str(tmp_path)}})
    manager = SessionManager(db=db, agent_factory=lambda: pytest.fail('constructed unsafe agent'))
    with pytest.raises(ValueError, match='local'):
        manager.update_cwd('external', str(tmp_path))
    db.close()


@pytest.mark.asyncio
async def test_cached_external_prompt_rechecks_backend(tmp_path, monkeypatch):
    from hermes_cli import config
    from acp_adapter.server import HermesACPAgent
    from acp.schema import TextContentBlock
    monkeypatch.setattr(config, 'load_config', lambda: {'terminal': {'backend': 'local'}})
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session(session_id='external', source='cli')
    manager = SessionManager(db=db, agent_factory=lambda: SimpleNamespace(model='test',
        run_conversation=lambda **kw: pytest.fail('ran with unsafe backend')))
    manager.bind_workspace('external', str(tmp_path))
    manager.update_cwd('external', str(tmp_path))
    monkeypatch.setattr(config, 'load_config', lambda: {'terminal': {'backend': 'ssh'}})
    monkeypatch.setenv('TERMINAL_ENV', 'ssh')
    server = HermesACPAgent(session_manager=manager)
    result = await server.prompt([TextContentBlock(type='text', text='hello')], 'external')
    assert result.stop_reason == 'refusal'
    db.close()
