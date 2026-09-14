"""Synthetic Zed Send Now: cancel active prompt, await it, send queued text."""
import asyncio
import threading
from types import SimpleNamespace

import pytest
from acp.schema import TextContentBlock

from acp_adapter.server import HermesACPAgent
from acp_adapter.session import SessionManager
from agent.turn_iteration_prep import begin_iteration
from tests.acp_adapter.test_acp_commands import FakeAgent, NoopDb, CaptureConn


class BoundaryCancelledAgent(FakeAgent):
    """No provider: pause at the actual core iteration-boundary interrupt seam."""
    def __init__(self):
        super().__init__()
        self.entered = threading.Event()
        self.stopped = threading.Event()
        self._interrupt_requested = False
        self.quiet_mode = True
        self._checkpoint_mgr = SimpleNamespace(new_turn=lambda: None)

    def _drain_pending_redirect(self):
        return None

    def interrupt(self):
        self._interrupt_requested = True
        self.stopped.set()

    def run_conversation(self, **kwargs):
        if not self.runs:
            self.runs.append(kwargs['user_message'])
            self.entered.set()
            assert self.stopped.wait(5), 'cancel was not delivered'
            verdict = begin_iteration(
                self, messages=[], conversation_history=[],
                original_user_message=kwargs['user_message'], api_call_count=1,
                interrupted=False, _turn_exit_reason='unknown',
            )
            assert verdict.action == 'break'
            # Core initializes final_response=None; boundary cancel does not set it.
            return {'final_response': None, 'messages': [], 'interrupted': verdict.interrupted}
        self._interrupt_requested = False
        return super().run_conversation(**kwargs)


@pytest.mark.asyncio
@pytest.mark.parametrize('overlap', [False, True])
async def test_send_now_cancel_and_following_normal_prompt_recover(overlap):
    fake = BoundaryCancelledAgent()
    manager = SessionManager(agent_factory=lambda **kwargs: fake, db=NoopDb())
    server = HermesACPAgent(session_manager=manager)
    state = manager.create_session(cwd='.')
    server.on_connect(CaptureConn())
    fake._supports_active_turn_redirect = False

    async def send(text):
        return await server.prompt(session_id=state.session_id,
                                   prompt=[TextContentBlock(type='text', text=text)])

    active = asyncio.create_task(send('original synthetic task'))
    assert await asyncio.to_thread(fake.entered.wait, 5)
    # Queue lives in Zed, NOT Hermes, until explicit Send Now invokes cancel.
    queued = 'synthetic queued correction'
    await server.cancel(state.session_id)
    if overlap:
        # Also cover clients sending before the cancelled executor has finished.
        await send(queued)
    try:
        response = await asyncio.wait_for(active, 10)
    except AttributeError as exc:
        # RED diagnostic: the completion crash strands the admission flag, not a held lock.
        assert str(exc) == "'NoneType' object has no attribute 'startswith'"
        assert state.is_running and state.cancel_event.is_set()
        assert state.runtime_lock.acquire(blocking=False)
        state.runtime_lock.release()
        await send('retry after failure')
        assert len(fake.runs) == 1
        assert 'retry after failure' in state.queued_prompts
        raise
    assert response.stop_reason == 'cancelled'
    assert not state.is_running
    if not overlap:
        assert (await send(queued)).stop_reason == 'end_turn'
    assert (await send('subsequent ordinary prompt')).stop_reason == 'end_turn'
    assert len(fake.runs) == 3
    assert 'synthetic queued correction' in fake.runs[1]
    assert fake.runs[2] == 'subsequent ordinary prompt'
    assert not state.is_running
    assert not state.cancel_event.is_set()
    assert state.queued_prompts == []
    assert state.agent is fake
    assert 'original synthetic task' in fake.runs[1]
