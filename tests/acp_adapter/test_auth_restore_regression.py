"""Regression: restored ACP custom billing class must recover named route auth."""
import sys
from types import SimpleNamespace
from unittest.mock import patch
import anthropic
import pytest
from acp_adapter.session import SessionManager
from agent.anthropic_adapter import build_anthropic_client
import hermes_cli.runtime_provider as rp


def test_restored_custom_resolves_recorded_endpoint_credentials(monkeypatch,tmp_path):
    monkeypatch.setenv('HERMES_HOME',str(tmp_path))
    monkeypatch.delenv('ANTHROPIC_API_KEY',raising=False)
    monkeypatch.delenv('ANTHROPIC_AUTH_TOKEN',raising=False)
    url='https://fixture-route.invalid/anthropic'
    cfg={'model':{'provider':'custom:Fixture','default':'test','api_mode':'anthropic_messages'},'custom_providers':[{'name':'Fixture','base_url':url,'api_mode':'anthropic_messages','api_key':'synthetic-regression-key'}]}
    monkeypatch.setattr(rp._config_mod,'load_config',lambda:cfg)
    monkeypatch.setattr(rp,'load_pool',lambda *a,**k:None)
    monkeypatch.setattr(rp,'get_secret_str',lambda *a,**k:'')
    monkeypatch.setattr('acp_adapter.session._register_task_cwd',lambda *a:None)
    monkeypatch.setattr('hermes_cli.mcp_startup.ensure_mcp_discovery_before_agent_build',lambda **k:None)
    monkeypatch.setitem(sys.modules,'run_agent',SimpleNamespace(AIAgent=lambda **kw:SimpleNamespace(**kw)))
    manager=SessionManager(db=SimpleNamespace())
    fresh=manager._make_agent(session_id='fresh',cwd=str(tmp_path))
    restored=manager._make_agent(session_id='restored',cwd=str(tmp_path),requested_provider='custom',base_url=url,api_mode='anthropic_messages')
    assert fresh.api_key=='synthetic-regression-key'
    assert restored.api_key==fresh.api_key
    client=build_anthropic_client(restored.api_key,restored.base_url)
    try:
        client._build_headers(anthropic._models.FinalRequestOptions.construct(method='post',url='/v1/messages'))
    finally:
        client.close()
