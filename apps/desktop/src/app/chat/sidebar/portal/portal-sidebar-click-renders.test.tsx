// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as api from '@/api/client'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { SidebarProvider } from '@/components/ui/sidebar'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { registry } from '@/contrib/registry'
import type { SessionInfo } from '@/hermes'
import { $fleetRoster } from '@/store/fleet-roster'
import { $activeGatewayProfile } from '@/store/profile'
import {
  $activeSessionId,
  $connection,
  $gatewayState,
  $selectedStoredSessionId,
  $sessions,
  setSelectedStoredSessionId
} from '@/store/session'
import { recordSessionEventScope } from '@/store/session-states'
import { stubMenuDomApis } from '@/test/jsdom'

import type * as RowIndicator from './portal-row-indicator'
import type * as SidebarMotion from './portal-sidebar-motion'

// Hooks every chat row and every agent card call once per render: counting them counts renders,
// whatever the compiler memoizes around them.
const renders = vi.hoisted(() => ({ cards: 0, rows: 0 }))

vi.mock('./portal-row-indicator', async importOriginal => {
  const actual = await importOriginal<typeof RowIndicator>()

  return {
    ...actual,
    useTitleRevealMask: () => {
      renders.rows += 1

      return actual.useTitleRevealMask()
    }
  }
})

vi.mock('./portal-sidebar-motion', async importOriginal => {
  const actual = await importOriginal<typeof SidebarMotion>()

  return {
    ...actual,
    useAgentOutline: (...args: Parameters<typeof actual.useAgentOutline>) => {
      renders.cards += 1

      return actual.useAgentOutline(...args)
    }
  }
})

vi.mock('@/store/projects', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  refreshProjectTree: vi.fn(async () => undefined),
  scanAndRecordRepos: vi.fn(async () => undefined)
}))
vi.mock('@/plugins/hermes-bots/roster-actions', () => ({ openRosterBot: vi.fn(async () => true) }))
vi.mock('@/plugins/hermes-bots/create-dialog', () => ({ CreateGroupChatDialog: () => null }))
vi.mock('@/plugins/hermes-bots/i18n', async original =>
  (await import('@/test/bots-screen-mocks')).botsI18nMock(original)
)

import { PortalSidebar } from './portal-sidebar'

const MACHINES = ['m0', 'm1', 'm2', 'm3']
const AGENTS = MACHINES.flatMap(connectionId => [{ connectionId, profile: 'default' }]).concat([
  { connectionId: 'm0', profile: 'coder' },
  { connectionId: 'm1', profile: 'ops' }
])
const CHATS_PER_AGENT = 3

const now = Date.now() / 1000

const SESSIONS = AGENTS.flatMap(({ connectionId, profile }, a) =>
  Array.from({ length: CHATS_PER_AGENT }, (_, i) => {
    const n = a * CHATS_PER_AGENT + i

    return {
      connection_id: connectionId,
      id: `chat-${connectionId}-${profile}-${i}`,
      last_active: now - n * 60,
      message_count: 2,
      profile,
      source: 'desktop',
      started_at: now - n * 60 - 30,
      title: `Chat ${n}`
    } as unknown as SessionInfo
  })
)

const noop = () => undefined

function mount() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <StableNavigateProvider>
          <RootTooltipProvider>
            <SidebarProvider>
              <PortalSidebar
                currentView="chat"
                onArchiveSession={noop}
                onBranchSession={noop}
                onDeleteSession={noop}
                onLoadMoreSessions={noop}
                onManageCronJob={noop}
                onNavigate={noop}
                onNewSessionInWorkspace={noop}
                onNewSessionSplit={noop}
                onResumeSession={id => setSelectedStoredSessionId(id)}
                onRetrySessions={noop}
                onTriggerCronJob={async () => undefined}
              />
            </SidebarProvider>
          </RootTooltipProvider>
        </StableNavigateProvider>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

const rowOf = (container: HTMLElement, id: string) =>
  [...container.querySelectorAll<HTMLElement>('.portal-session-item')]
    .find(item => item.dataset.sessionKey?.includes(id))
    ?.querySelector<HTMLElement>('.portal-session-row') ?? null

describe('PortalSidebar session click', () => {
  beforeEach(() => {
    stubMenuDomApis()
    $gatewayState.set('open')
    $connection.set({ connectionId: 'm0' } as never)
    $activeGatewayProfile.set('default')
    $fleetRoster.set({
      agents: AGENTS,
      sources: MACHINES.map(connectionId => ({ connectionId, kind: 'remote', label: connectionId, reachable: true }))
    } as never)
    $sessions.set(SESSIONS)
    $selectedStoredSessionId.set(null)
    $activeSessionId.set(null)
  })

  afterEach(() => {
    cleanup()
    $fleetRoster.set(null)
    $sessions.set([])
    $selectedStoredSessionId.set(null)
    $connection.set(null)
    $gatewayState.set('idle')
  })

  it('hosts a global plugin list once, preserving its fold across search and unload', () => {
    const { container } = mount()
    const add = () => registry.register({
      area: 'sidebar.section', id: 'test-list', source: 'plugin:test',
      data: { label: 'Across gateways', position: 'top' }, render: () => <span>plugin row</span>
    })
    let dispose!: () => void
    act(() => { dispose = add() })
    const header = () => screen.getByRole('button', { name: 'Across gateways' })
    expect(container.querySelector('.portal-sidebar-sections')?.firstElementChild?.contains(header())).toBe(true)
    expect(screen.getAllByText('plugin row')).toHaveLength(1)
    fireEvent.click(header())
    expect(screen.queryByText('plugin row')).toBeNull()
    act(() => { dispose() })
    expect(screen.queryByText('Across gateways')).toBeNull()
    act(() => { dispose = add() })
    expect(header().getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(header())
    act(() => { window.dispatchEvent(new Event('hermes:focus-session-search')) })
    const input = container.querySelector<HTMLInputElement>('input[type="search"], input[aria-label]')!
    fireEvent.change(input, { target: { value: 'Chat' } })
    expect(screen.queryByText('Across gateways')).toBeNull()
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByText('plugin row')).toBeTruthy()
    act(() => { dispose() })
  })

  it('reveals a folded plugin from native search without changing the open chat', () => {
    const dispose = registry.register({
      area: 'sidebar.section', id: 'test:folded', data: { label: 'Folded', defaultCollapsed: true },
      render: () => <span>revealed list</span>
    })
    const { container } = mount()
    expect(screen.queryByText('revealed list')).toBeNull()
    act(() => { window.dispatchEvent(new Event('hermes:focus-session-search')) })
    fireEvent.change(container.querySelector<HTMLInputElement>('input[type="search"], input[aria-label]')!, {
      target: { value: 'Chat' }
    })
    act(() => { window.dispatchEvent(new CustomEvent('hermes:reveal-sidebar-section', { detail: 'test:folded' })) })
    expect(screen.getByText('revealed list')).toBeTruthy()
    expect($selectedStoredSessionId.get()).toBeNull()
    act(() => { dispose() })
  })

  it('isolates a broken bottom section from the other lists and the native drawer', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = registry.register({
      area: 'sidebar.section', id: 'test:broken', data: { label: 'Broken' },
      render: () => { throw new Error('section test') }
    })
    const healthy = registry.register({
      area: 'sidebar.section', id: 'test:healthy', data: { label: 'Healthy' },
      render: () => <span>healthy row</span>
    })
    try {
      const { container } = mount()
      expect(screen.getByText('test:broken')).toBeTruthy()
      expect(screen.getByText('healthy row')).toBeTruthy()
      expect(rowOf(container, SESSIONS[0].id)).toBeTruthy()
      expect(container.querySelector('.portal-sidebar-sections')?.lastElementChild?.textContent).toContain('Healthy')
    } finally {
      log.mockRestore()
      act(() => { broken(); healthy() })
    }
  })

  it('paints Mark as unread before the remote write and rolls back a rejected write', async () => {
    const pending = Promise.withResolvers<never>()
    const request = vi.spyOn(api, 'hermesApi').mockReturnValue(pending.promise)
    const { container } = mount()
    const mark = () => rowOf(container, SESSIONS[0].id)?.querySelector('[data-slot="session-status"]')?.getAttribute('data-state')

    try {
      fireEvent.keyDown(screen.getByRole('button', { name: 'Session actions: Chat 0' }), { key: 'Enter' })
      fireEvent.click(await screen.findByRole('menuitem', { name: /Mark as unread/ }))
      expect(mark()).toBe('unread')
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'm0', profile: 'default' }))
    } finally {
      pending.reject(new Error('offline'))
      request.mockRestore()
      await waitFor(() => expect(mark()).toBe('idle'))
    }
  })

  it('re-renders only the agents a click leaves and lands on, not every agent and chat', () => {
    const { container } = mount()
    const from = SESSIONS[0].id
    const to = SESSIONS[SESSIONS.length - 1].id

    expect(container.querySelectorAll('.portal-session-row')).toHaveLength(SESSIONS.length)
    act(() => {
      fireEvent.click(rowOf(container, from)!)
    })
    expect(rowOf(container, from)?.getAttribute('aria-current')).toBe('page')

    renders.rows = 0
    renders.cards = 0
    act(() => {
      fireEvent.click(rowOf(container, to)!)
    })
    // The resume then binds the target agent's runtime, which moves the focused chat's owner.
    act(() => {
      recordSessionEventScope({ connectionId: 'm1', profile: 'ops', session_id: 'runtime-to' })
      $activeSessionId.set('runtime-to')
    })

    // The selection moved: the old row let go of it, the new one holds it.
    expect(rowOf(container, from)?.getAttribute('aria-current')).toBeNull()
    expect(rowOf(container, to)?.getAttribute('aria-current')).toBe('page')
    // Two agent cards and their two chat lists, whatever the fleet's size.
    expect(renders.cards).toBeLessThanOrEqual(2)
    expect(renders.rows).toBeLessThanOrEqual(2 * CHATS_PER_AGENT)
  })

  it('keeps a click inside search results to the lists it leaves and lands on', () => {
    const { container } = mount()
    const from = SESSIONS[0].id
    const to = SESSIONS[SESSIONS.length - 1].id

    act(() => {
      window.dispatchEvent(new Event('hermes:focus-session-search'))
    })
    act(() => {
      fireEvent.change(container.querySelector<HTMLInputElement>('input[type="search"], input[aria-label]')!, {
        target: { value: 'Chat' }
      })
    })
    act(() => {
      fireEvent.click(rowOf(container, from)!)
    })

    renders.rows = 0
    renders.cards = 0
    act(() => {
      fireEvent.click(rowOf(container, to)!)
    })

    expect(rowOf(container, to)?.getAttribute('aria-current')).toBe('page')
    expect(renders.rows).toBeLessThanOrEqual(2 * CHATS_PER_AGENT)
  })
})
