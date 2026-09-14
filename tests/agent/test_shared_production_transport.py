"""Real production-mode agent with synthetic HTTP transport only (no credentials)."""
import json
import httpx
from hermes_state import SessionDB


def test_real_anthropic_agent_replays_refreshed_history(tmp_path, monkeypatch):
    import socket
    monkeypatch.setattr(socket.socket, 'connect', lambda *a: (_ for _ in ()).throw(AssertionError('network forbidden')))
    requests = []
    def handle(request):
        payload = json.loads(request.content)
        requests.append(payload)
        message = {'id': 'msg_synthetic', 'type': 'message', 'role': 'assistant',
                   'model': 'gc/grok-4.6', 'content': [{'type': 'text', 'text': 'synthetic answer'}],
                   'stop_reason': 'end_turn', 'stop_sequence': None,
                   'usage': {'input_tokens': 20, 'output_tokens': 5}}
        if payload.get('stream'):
            events = [
                {'type': 'message_start', 'message': {**message, 'content': [], 'stop_reason': None}},
                {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}},
                {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'synthetic answer'}},
                {'type': 'content_block_stop', 'index': 0},
                {'type': 'message_delta', 'delta': {'stop_reason': 'end_turn', 'stop_sequence': None}, 'usage': {'output_tokens': 5}},
                {'type': 'message_stop'},
            ]
            body = ''.join('event: ' + e['type'] + '\ndata: ' + json.dumps(e) + '\n\n' for e in events)
            return httpx.Response(200, content=body, headers={'content-type': 'text/event-stream'})
        return httpx.Response(200, json=message)
    monkeypatch.setattr(httpx.HTTPTransport, 'handle_request', lambda self, request: handle(request))
    from run_agent import AIAgent
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session('shared', 'telegram', model_config={'acp_execution_binding': {'cwd': str(tmp_path)}})
    db.append_message('shared', 'user', 'old question')
    db.append_message('shared', 'assistant', 'old answer')
    stale = db.get_messages_as_conversation('shared')
    agent = AIAgent(base_url='http://synthetic.invalid', api_key='synthetic-only',
        provider='custom:Omniroute', api_mode='anthropic_messages', model='gc/grok-4.6',
        session_id='shared', session_db=db, platform='acp', enabled_toolsets=[],
        skip_context_files=True, skip_memory=True, skip_background_review=True,
        quiet_mode=True, max_iterations=1)
    db.append_message('shared', 'user', 'fresh question')
    signed = {'type': 'thinking', 'thinking': 'synthetic reasoning', 'signature': 'synthetic-signature+/='}
    db.append_message('shared', 'assistant', 'fresh answer', reasoning_details=[signed])
    db.append_message('shared', 'user', 'tool question')
    db.append_message('shared', 'assistant', '', tool_calls=[{
        'id': 'synthetic_call', 'type': 'function',
        'function': {'name': 'terminal', 'arguments': '{"command":"pwd"}'}}])
    db.append_message('shared', 'tool', 'synthetic tool result', tool_call_id='synthetic_call', tool_name='terminal')
    db.append_message('shared', 'assistant', 'tool answer')
    try:
        result = agent.run_conversation('next question', conversation_history=stale)
        assert result['final_response'] == 'synthetic answer'
        assert requests
        blocks = [block for message in requests[-1]['messages']
                  for block in message['content'] if isinstance(block, dict)]
        # Third-party Anthropic endpoints intentionally strip proprietary thinking
        # signatures. Sharing must preserve DB sidecars, not override that policy.
        assert not any(block.get('type') in ('thinking', 'redacted_thinking') for block in blocks)
        refreshed = db.get_messages_as_conversation('shared')
        fresh = next(message for message in refreshed if message.get('content') == 'fresh answer')
        assert fresh['reasoning_details'] == [signed]
        use = next(block for block in blocks if block.get('type') == 'tool_use')
        result_block = next(block for block in blocks if block.get('type') == 'tool_result')
        assert use['id'] == result_block['tool_use_id'] == 'synthetic_call'
        assert use['input'] == {'command': 'pwd'}
        assert result_block['content'] == 'synthetic tool result'
        encoded = json.dumps(requests[-1]['messages'])
        assert 'fresh question' in encoded and 'fresh answer' in encoded
        assert encoded.index('old answer') < encoded.index('fresh question') < encoded.index('next question')
    finally:
        db.close()
