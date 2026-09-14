"""Independent boundary review: credential routing and completion cleanup."""
import sys
from types import SimpleNamespace

import pytest
from acp_adapter.session import SessionManager
from acp_adapter.server import HermesACPAgent
from tests.acp_adapter.test_acp_commands import FakeAgent, NoopDb, CaptureConn
import hermes_cli.runtime_provider as rp


@pytest.mark.parametrize('scenario', ['unknown', 'collision'])
def test_restore_refuses_unverified_historical_endpoint(monkeypatch, tmp_path, scenario):
    url = 'https://historical.invalid/anthropic'
    cfg = {'model': {'provider': 'custom:Current', 'default': 'test'},
           'providers': {'Current': {'base_url': 'https://current.invalid/v1', 'api_key': 'synthetic-current'}},
           'custom_providers': []}
    if scenario == 'collision':
        cfg['custom_providers'] = [{'name': 'Current', 'base_url': url, 'api_key': 'synthetic-historical'}]
    monkeypatch.setenv('HERMES_HOME', str(tmp_path))
    monkeypatch.setattr(rp._config_mod, 'load_config', lambda: cfg)
    monkeypatch.setattr(rp, 'load_pool', lambda *a, **k: None)
    monkeypatch.setattr(rp, 'get_secret_str', lambda *a, **k: 'synthetic-env')
    monkeypatch.setattr('acp_adapter.session._register_task_cwd', lambda *a: None)
    monkeypatch.setattr('hermes_cli.mcp_startup.ensure_mcp_discovery_before_agent_build', lambda **k: None)
    built = []
    monkeypatch.setitem(sys.modules, 'run_agent', SimpleNamespace(AIAgent=lambda **kw: built.append(kw) or SimpleNamespace(**kw)))
    with pytest.raises(ValueError, match='historical custom endpoint'):
        SessionManager(db=SimpleNamespace())._make_agent(session_id='restore', cwd=str(tmp_path), requested_provider='custom', base_url=url)
    assert not built


@pytest.mark.asyncio
@pytest.mark.parametrize('failure', ['persistence', 'delivery', 'invalid_text'])
async def test_completion_error_releases_admission_and_preserves_queue(monkeypatch, failure):
    manager = SessionManager(agent_factory=lambda **kw: FakeAgent(), db=NoopDb())
    state = manager.create_session(cwd='.')
    server = HermesACPAgent(session_manager=manager)
    state.is_running = True
    state.current_prompt_text = 'interrupted original'
    state.interrupted_prompt_text = 'interrupted original'
    state.cancel_event.set()
    state.queued_prompts.append('pending correction')
    def fail(*a):
        raise RuntimeError('synthetic persistence failure')
    conn = CaptureConn()
    result = {'final_response': 'synthetic reply'}
    expected = RuntimeError
    if failure == 'persistence':
        monkeypatch.setattr(manager, 'save_session', fail)
        result['messages'] = []
    elif failure == 'delivery':
        async def fail_delivery(*a):
            raise RuntimeError('synthetic delivery failure')
        conn.session_update = fail_delivery
    else:
        result['final_response'] = {'not': 'text'}
        expected = TypeError
    with pytest.raises(expected):
        await server._finish_turn(state, state.session_id, conn, result, None, False)
    assert not state.is_running
    assert not state.cancel_event.is_set()
    assert state.queued_prompts == ['pending correction']
    assert state.interrupted_prompt_text == 'interrupted original'


@pytest.mark.asyncio
async def test_queue_delivery_error_keeps_pending_prompt():
    manager = SessionManager(agent_factory=lambda **kw: FakeAgent(), db=NoopDb())
    state = manager.create_session(cwd='.')
    server = HermesACPAgent(session_manager=manager)
    state.is_running = True
    state.queued_prompts.append('pending correction')
    conn = CaptureConn()
    async def fail(*a):
        raise RuntimeError('synthetic queue delivery failure')
    conn.session_update = fail
    with pytest.raises(RuntimeError):
        await server._finish_turn(state, state.session_id, conn, {'final_response': None}, None, False)
    assert state.queued_prompts == ['pending correction']
    assert not state.is_running
