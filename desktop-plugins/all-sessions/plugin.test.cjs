const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const test = require('node:test')
const vm = require('node:vm')

const source = readFileSync(`${__dirname}/plugin.js`, 'utf8')
const route = (connectionId, profile = 'default', targetProfile = profile) => ({ connectionId, profile, targetProfile })
const desktop = route('desktop')
const remote = route('remote')
const offline = route('offline')
const picture = 'data:image/png;base64,aW1hZ2U='

function fixture({ routes = [desktop, remote], rows = {}, sources = [], agents = [], faults = {} } = {}) {
  const calls = []
  const notifications = []
  const reveal = []
  const navigated = []
  const shell = { portal: false }
  const sections = []
  const host = {
    profileRoutes: async () => routes,
    agents: async () => ({ sources, agents }),
    requestProfile: async (...args) => {
      calls.push(args)
      return { found: true, data: picture }
    },
    openSession: async (...args) => calls.push(args),
    notify: args => notifications.push(args),
    revealPane: pane => reveal.push(pane),
    navigate: path => navigated.push(path)
  }
  let api = async request => {
    calls.push(request)
    const query = new URL(request.path, 'http://desktop.invalid').searchParams
    const offset = Number(query.get('offset'))
    if (faults[request.connectionId]) return faults[request.connectionId](offset)
    const all = rows[request.connectionId] ?? []
    const response = { total: all.length, offset, sessions: all.slice(offset, offset + Number(query.get('limit'))) }
    return response
  }
  const jsx = (type, props, key) => ({ type, props, key })
  const store = new Map()
  const unreadCalls = []
  const context = {
    window: { hermesDesktop: { api: request => api(request) } }, host, PALETTE_AREA: 'palette',
    document: { documentElement: { dataset: { get shell() { return shell.portal ? 'portal' : undefined } } } }, URLSearchParams, jsx, jsxs: jsx,
    SessionStatusDot: 'SessionStatusDot', Date, Codicon: 'Codicon', setTimeout, clearTimeout, Promise, crypto: { randomUUID: () => 'uuid-1' },
    ContextMenu: 'ContextMenu', ContextMenuTrigger: 'ContextMenuTrigger', ContextMenuContent: 'ContextMenuContent',
    ContextMenuItem: 'ContextMenuItem', ContextMenuSeparator: 'ContextMenuSeparator',
    queryClient: { invalidateQueries: async q => calls.push(['invalidate', q]) },
    markSessionUnreadFinished: (id, profile) => unreadCalls.push(['mark', id, profile]),
    ackStoredSessionId: (id, profile) => unreadCalls.push(['ack', id, profile]),
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)) }
  }
  // Strip the (multi-line) ES imports; the context supplies the SDK names.
  const sanitized = source.replace(/^import[\s\S]*?from '[^']+'\n/gm, '').replace('export default {', 'const plugin = {')
  const plugin = vm.runInNewContext(`${sanitized}\n;({ plugin, listRoute, loadSessions, loadAvatar, openRow, openAndRead, SessionRow, sourceLabel, isWorking, isUnread, syncUnread, seenState, splitPinned, readHidden, writeHidden, FilterPanel, DEFAULT_HIDDEN, mutateRow, actions, RowMenu, lastResults, lastRouteSnapshots, readHiddenGateways, writeHiddenGateways, SourceIcon, ICONS, readHiddenProfiles, writeHiddenProfiles, searchAll, searchRoute, matchesQuery, ProfileIcon })`, context)
  return { ...plugin, calls, notifications, reveal, navigated, shell, sections, unreadCalls, store,
    enableSections: () => { host.revealSidebarSection = id => sections.push(id) },
    setApi: next => { api = async request => (calls.push(request), next(request)) } }
}

const chat = (id, source, last_active, extras = {}) => ({ id, source, last_active, profile: 'default', title: id, ...extras })
const value = input => JSON.parse(JSON.stringify(input))

test('returns one recency-sorted stream: Discord, Telegram, and Desktop with distinct bot owners', async () => {
  const f = fixture({
    rows: { desktop: [chat('same', 'desktop', 10)], remote: [chat('same', 'discord', 30), chat('tg', 'telegram', 20)] },
    agents: [{ connectionId: 'remote', profile: 'default', profileMetadata: { display_name: 'Dorothy' } }]
  })
  const result = await f.loadSessions(100)
  assert.deepEqual(value(result.rows.map(r => r.source)), ['discord', 'telegram', 'desktop'])
  assert.equal(new Set(result.rows.map(r => r.key)).size, 3)
  assert.equal(result.rows[0].bot.name, 'Dorothy')
  assert.equal(result.hasOlder, false)
  for (const call of f.calls) {
    const query = new URL(call.path, 'https://unused.invalid').searchParams
    assert.equal(query.get('profile'), 'default')
    assert.equal(query.get('order'), 'recent')
    assert(!query.has('source') && !query.has('exclude_sources'))
    assert.equal(call.method, 'GET')
  }
  const row = f.SessionRow({ row: result.rows[0], active: false })
  assert.equal(row.props['data-session-source'], 'discord')
  await row.props.onClick()
  assert.deepEqual(value(f.calls.at(-1)), ['same', { route: remote, profile: 'default', intent: 'in-place', keepAllProfilesScope: true }])
})

test('reads older pages with real offsets, reports older globally, and discards duplicate aliases', async () => {
  const rows = Array.from({ length: 215 }, (_, i) => chat(`tg-${i}`, 'telegram', 300 - i))
  const f = fixture({
    routes: [route('remote', 'alias', 'default'), remote],
    rows: { remote: rows }
  })
  const first = await f.loadSessions(100)
  assert.equal(first.rows.length, 100)
  assert.equal(first.hasOlder, true)
  assert.equal(first.rows[99].id, 'tg-99')
  assert.equal(first.rows[0].route.profile, 'default')
  const all = await f.loadSessions(300)
  assert.equal(all.rows.length, 215)
  assert.equal(all.hasOlder, false)
  assert.deepEqual(f.calls.map(call => new URL(call.path, 'http://desktop.invalid').searchParams.get('offset')), ['0', '0', '100', '200'])
})

test('keeps healthy data and flags incomplete pages and unavailable gateways', async () => {
  const f = fixture({
    routes: [desktop, offline],
    rows: { desktop: [chat('ok', 'desktop', 1)] },
    sources: [{ connectionId: 'missing', reachable: false, label: 'Missing' }],
    faults: { offline: () => ({ sessions: [], total: 3, offset: 0 }) }
  })
  const result = await f.loadSessions(100)
  assert.deepEqual(value(result.rows.map(r => r.id)), ['ok'])
  assert.equal(result.issues.length, 2)
})

test('keeps a visible short terminal page when the total also counts hidden sessions', async () => {
  const rows = Array.from({ length: 97 }, (_, i) => chat(`discord-${i}`, 'discord', 300 - i))
  const f = fixture({ faults: { remote: offset => ({ sessions: rows, total: 98, offset, limit: 100 }) } })
  const result = await f.listRoute(remote, 100)
  assert.equal(result.rows.length, 97)
  assert.equal(result.older, false)
})

test('fails closed on a cross-gateway row and does not count pinned extras as a page', async () => {
  const f = fixture({ faults: { remote: offset => ({
    total: 2, offset, sessions: [chat('one', 'discord', 30), chat('old-pin', 'desktop', 1)]
  }) } })
  assert.equal((await f.listRoute(remote, 1)).rows[0].id, 'one')
  assert.equal((await f.listRoute(remote, 1)).rows.length, 1)
  const invalid = fixture({ faults: { remote: () => ({
    total: 1, offset: 0, sessions: [chat('crossed', 'discord', 30, { connection_id: 'desktop' })]
  }) } })
  await assert.rejects(invalid.listRoute(remote, 100), /unexpected session page/)
})

test('loads the real profile avatar via its owner route, never requests remote image URLs', async () => {
  const f = fixture()
  assert.equal(await f.loadAvatar({ route: remote, image: picture }), picture)
  assert.equal(f.calls.length, 0)
  const alias = route('remote', 'alias', 'backend')
  assert.equal(await f.loadAvatar({ route: alias, image: 'https://unused.invalid/' }), picture)
  assert.deepEqual(value(f.calls[0]), [alias, 'profiles.get_asset', { name: 'backend', asset: 'avatar' }, 12000])
})

test('registers an additive sidebar tab and command to reveal it', () => {
  const f = fixture()
  const registered = []
  f.plugin.register({ register: c => registered.push(c) })
  const pane = registered.find(c => c.area === 'panes')
  assert.deepEqual(value(pane.data.dock), { pane: 'sessions', pos: 'center', enforce: true })
  registered.find(c => c.area === 'palette').data.run()
  assert.deepEqual(f.reveal, ['all-sessions:pane'])
})

test('a section-capable Portal keeps the real list in the drawer, not the workspace', () => {
  const f = fixture()
  f.enableSections()
  f.shell.portal = true
  const registered = []
  f.plugin.register({ register: c => registered.push(c) })
  const section = registered.find(c => c.area === 'sidebar.section')
  assert.equal(section.data.label, 'All Sessions')
  assert.equal(section.data.position, 'top')
  assert.equal(section.render().type, registered.find(c => c.area === 'panes').render().type)
  assert.ok(!registered.some(c => ['routes', 'sidebar.nav'].includes(c.area)))
  const run = registered.find(c => c.area === 'palette').data.run
  run()
  assert.deepEqual(f.sections, [`all-sessions:${section.id}`])
  assert.deepEqual(f.navigated, [])
  f.shell.portal = false
  run()
  assert.deepEqual(f.reveal, ['all-sessions:pane'])
})

test('expanded All Sessions fills the drawer without shrinking the native lists below it', () => {
  const f = fixture()
  f.enableSections()
  const entries = []
  f.plugin.register({ register: c => entries.push(c) })
  const view = area => entries.find(c => c.area === area).render()
  assert.equal(view('panes').props.children, undefined)
  const style = view('sidebar.section').props.children
  assert.equal(style?.type, 'style')
  const css = style.props.children
  assert.ok(css.includes('[data-section-id="all-sessions:list"][data-open="true"]'))
  assert.ok(css.includes('flex: 0 0 100%'))
  assert.ok(css.includes('flex-shrink: 0'))
  assert.ok(!css.includes('display: none'))
})

// Stock 1.0.7 still needs the rail fallback.
test('registers a routed page and rail entry for the Portal shell', () => {
  const f = fixture()
  const registered = []
  f.plugin.register({ register: c => registered.push(c) })
  const page = registered.find(c => c.area === 'routes')
  const nav = registered.find(c => c.area === 'sidebar.nav')
  assert.equal(page.data.path, '/all-sessions')
  assert.equal(typeof page.render, 'function')
  assert.deepEqual(value(nav.data), { codicon: 'comment-discussion', label: 'All Sessions', path: '/all-sessions' })
})

test('the palette command opens the page in Portal and the pane in classic', () => {
  const f = fixture()
  const registered = []
  f.plugin.register({ register: c => registered.push(c) })
  const run = registered.find(c => c.area === 'palette').data.run
  f.shell.portal = true
  run()
  assert.deepEqual(f.navigated, ['/all-sessions'])
  assert.deepEqual(f.reveal, [])
  f.shell.portal = false
  run()
  assert.deepEqual(f.reveal, ['all-sessions:pane'])
})

// ── live state: glow, unread dot, auto-refresh ───────────────────────────────
const now = () => Date.now() / 1000

test('glows only while the gateway stamps a fresh mid-turn activity label', () => {
  const f = fixture()
  assert.equal(f.isWorking({ last_activity_description: 'calling tool: terminal', last_activity_at: now() - 5 }), true)
  assert.equal(f.isWorking({ last_activity_description: '', last_activity_at: now() - 5 }), false, 'label cleared = turn over')
  assert.equal(f.isWorking({ last_activity_description: 'receiving stream response', last_activity_at: now() - 1800 }), false, 'stale label from a dead turn')
  assert.equal(f.isWorking({ last_activity_description: 'x', last_activity_at: now(), ended_at: 1 }), false)
})

test('loadSessions marks working rows and the row renders the app arc + status dot', async () => {
  const f = fixture({ rows: { remote: [chat('busy', 'ticktick', now(), { last_activity_description: 'thinking', last_activity_at: now() - 3 })] } })
  const { rows } = await f.loadSessions(100)
  assert.equal(rows[0].working, true)
  const el = f.SessionRow({ row: rows[0], active: false })
  assert.equal(el.props['data-working'], 'true')
  const kids = el.props.children.filter(Boolean)
  assert.equal(kids[0].props.className, 'arc-border arc-row')
  assert.equal(kids[1].props.children.type, 'SessionStatusDot')
  assert.equal(kids[1].props.children.props.storedSessionId, 'busy')
})

test('a reply that lands after you last looked is unread; opening it clears it and persists', async () => {
  const f = fixture({ rows: { remote: [] } })
  const base = f.seenState().baseline
  const row = { ...chat('tt', 'ticktick', base + 60), key: 'k1', route: remote }
  assert.equal(f.isUnread(row), true, 'activity after the first-run baseline')
  assert.equal(f.isUnread({ ...row, last_active: base - 60 }), false, 'history before install is read')
  assert.equal(f.isUnread({ ...row, working: true }), false, 'no dot while still working')
  assert.equal(f.isUnread({ ...row, source: 'cron' }), false, 'cron runs never light the dot')
  assert.equal(f.isUnread({ ...row, last_active: base - 60, unread: true }), true, 'backend watermark also counts')

  row.unreadNow = true
  f.syncUnread([row], () => false)
  assert.deepEqual(value(f.unreadCalls), [['mark', 'tt', 'default']])
  f.syncUnread([row], () => false)
  assert.equal(f.unreadCalls.length, 1, 'marks once, not every refresh')

  await f.openAndRead(row)
  assert.equal(f.isUnread(row), false)
  assert.deepEqual(value(f.unreadCalls.at(-1)), ['ack', 'tt', 'default'])
  assert.match(f.store.get('hermes.plugin.all-sessions.seen'), /"k1"/)

  const newer = { ...row, last_active: row.last_active + 30 }
  assert.equal(f.isUnread(newer), true, 'the next reply lights it again')
})

test('the session you are looking at never shows as unread', () => {
  const f = fixture()
  const row = { ...chat('open', 'telegram', f.seenState().baseline + 99), key: 'k2', route: remote, unreadNow: false }
  f.syncUnread([row], () => true)
  assert.equal(f.isUnread(row), false)
  assert.equal(f.unreadCalls.length, 0)
})

test('refreshes itself: no refresh button, interval set', () => {
  assert.doesNotMatch(source, /Refresh sessions/)
  assert.match(source, /refetchInterval: query =>/)
  assert.match(source, /REFRESH_BUSY_MS = 4_000/)
  assert.match(source, /REFRESH_IDLE_MS = 10_000/)
})

// ── source filter + pinned ───────────────────────────────────────────────────
test('one-shot and TickTick are hidden by default; the choice persists', () => {
  const f = fixture()
  assert.deepEqual(value(f.readHidden()), ['oneshot', 'ticktick', 'cron'], 'scheduled hidden too')
  f.writeHidden(['cron'])
  assert.deepEqual(value(f.readHidden()), ['cron'])
})

test('hidden sources are excluded server-side and never shown', async () => {
  const f = fixture({ rows: { desktop: [], remote: [
    chat('d', 'desktop', 30), chat('t', 'ticktick', 20), chat('o', 'oneshot', 10)
  ] } })
  const { rows } = await f.loadSessions(100, ['oneshot', 'ticktick'])
  assert.deepEqual(value(rows.map(r => r.id)), ['d'], 'client filter catches an old gateway that ignores the param')
  const sent = f.calls.filter(c => c.path).map(c => new URL(c.path, 'http://x.invalid').searchParams.get('exclude_sources'))
  assert(sent.length && sent.every(v => v === 'oneshot,ticktick'))
})

test('pinned chats go on top in their own section, newest first, and do not use up the page', () => {
  const f = fixture()
  const rows = [
    chat('r1', 'desktop', 50), chat('p1', 'telegram', 40, { pinned: true }), chat('r2', 'desktop', 30),
    chat('p2', 'desktop', 1, { pinned: true }), chat('r3', 'discord', 20)
  ]
  const { pinned, recent } = f.splitPinned(rows, 2)
  assert.deepEqual(value(pinned.map(r => r.id)), ['p1', 'p2'])
  assert.deepEqual(value(recent.map(r => r.id)), ['r1', 'r2'])
})

test('rename/pin/archive PATCH the row on its own gateway with the fenced revision', async () => {
  const row = { ...chat('s1', 'telegram', 1, { title: 'Old' }), key: 'k', route: remote }
  // swap the api for this test
  const f2 = fixture({ faults: { remote: offset => (offset === 0 ? { ok: true } : null) } })
  const calls = f2.calls
  await f2.actions.rename(row, 'New name')
  const snap = calls.find(c => c.path && c.path.includes('mutation-snapshot'))
  const patch = calls.find(c => c.method === 'PATCH')
  assert.equal(snap.connectionId, 'remote')
  assert.match(snap.path, /^\/api\/sessions\/s1\/mutation-snapshot\?profile=default$/)
  assert.equal(patch.connectionId, 'remote')
  assert.equal(patch.path, '/api/sessions/s1')
  assert.equal(patch.body.title, 'New name')
  assert.equal(patch.body.profile, 'default')
  assert(calls.some(c => Array.isArray(c) && c[0] === 'invalidate'), 'list refreshes after an edit')
  await f2.actions.archive(row)
  assert.deepEqual(value(calls.filter(c => c.method === 'PATCH').at(-1).body), { archived: true, pinned: false, profile: 'default' })
  await f2.actions.pin(row, true)
  assert.equal(calls.filter(c => c.method === 'PATCH').at(-1).body.pinned, true)
})

test('delete sends DELETE with profile, and a failure surfaces a toast instead of throwing', async () => {
  const f = fixture({ faults: { remote: () => ({ ok: true }) } })
  const row = { ...chat('gone', 'desktop', 1), key: 'k', route: remote }
  await f.actions.remove(row)
  const del = f.calls.find(c => c.method === 'DELETE')
  assert.match(del.path, /^\/api\/sessions\/gone\?profile=default/)
  const bad = fixture({ faults: { remote: () => { throw new Error('boom') } } })
  await bad.actions.remove(row)
  assert.match(bad.notifications.at(-1).message, /Delete failed: boom/)
})

test('right-click menu offers open, rename, pin, read state, archive and delete', () => {
  const f = fixture()
  const row = { ...chat('m', 'desktop', 1), key: 'k', route: remote, unreadNow: true }
  const renamed = []; const deleted = []
  const menu = f.RowMenu({ row, children: 'ROW', onRename: r => renamed.push(r.id), onDelete: r => deleted.push(r.id) })
  assert.equal(menu.props.children[0].type, 'ContextMenuTrigger')
  assert.equal(menu.props.children[0].props.asChild, true)
  const items = menu.props.children[1].props.children.filter(i => i.type === 'ContextMenuItem')
  assert.deepEqual(value(items.map(i => i.key)), ['Open', 'Rename…', 'Pin', 'Mark as read', 'Archive', 'Delete…'])
  items.find(i => i.key === 'Rename…').props.onSelect()
  items.find(i => i.key === 'Delete…').props.onSelect()
  assert.deepEqual(renamed, ['m']); assert.deepEqual(deleted, ['m'], 'delete asks for confirmation first')
  const pinnedMenu = f.RowMenu({ row: { ...row, pinned: true, unreadNow: false }, children: 'ROW', onRename() {}, onDelete() {} })
  const keys = pinnedMenu.props.children[1].props.children.filter(i => i.type === 'ContextMenuItem').map(i => i.key)
  assert(keys.includes('Unpin') && keys.includes('Mark as unread'))
})

// ── speed: a sleeping gateway must not hold the list ────────────────────────
test('loadSessions returns promptly even when one route hangs', async () => {
  const never = () => new Promise(() => {})
  const f = fixture()
  // Replace the api so the remote connection never resolves.
  const api = async request => {
    f.calls.push(request)
    if (request.connectionId === 'remote') return never()
    return { total: 1, offset: 0, sessions: [chat('desk-1', 'desktop', 5)] }
  }
  f.setApi(api)
  const t0 = Date.now()
  const page = await f.loadSessions(100, [], { routeTimeoutMs: 80, roster: false })
  const elapsed = Date.now() - t0
  assert(elapsed < 1500, `took ${elapsed}ms`)
  assert.deepEqual(value(page.rows.map(r => r.id)), ['desk-1'])
  assert(page.issues.some(i => /did not answer/.test(i.reason || '')), 'the slow gateway is reported')
})

test('a gateway that goes down falls back to its last known rows', async () => {
  const f = fixture({ rows: { desktop: [], remote: [chat('tg-1', 'telegram', 9)] } })
  const first = await f.loadSessions(100, [], { roster: false })
  assert.deepEqual(value(first.rows.map(r => r.id)), ['tg-1'])
  f.setApi(async () => { throw new Error('ssh timed out') })
  const second = await f.loadSessions(100, [], { roster: false })
  assert.deepEqual(value(second.rows.map(r => r.id)), ['tg-1'], 'cached rows keep the list usable')
  assert(second.issues.some(i => i.stale === true))
})

test('the last list is kept for instant repaint on remount', async () => {
  const f = fixture({ rows: { desktop: [], remote: [chat('tg-2', 'telegram', 9)] } })
  await f.loadSessions(100, ['oneshot'], { roster: false })
  const cached = f.lastResults.get(JSON.stringify([100, ['oneshot']]))
  assert(cached && cached.rows.length === 1, 'placeholder data available without a request')
})

// ── gateway filter ───────────────────────────────────────────────────────────
test('gateway choice starts as all, persists, and lists every gateway with a label', async () => {
  const f = fixture({ rows: { desktop: [chat('d1', 'desktop', 5)], remote: [chat('t1', 'telegram', 4)] },
    agents: [{ connectionId: 'remote', profile: 'default', profileMetadata: { display_name: 'Dorothy' } }] })
  assert.deepEqual(value(f.readHiddenGateways()), [])
  const page = await f.loadSessions(100, [], { roster: false })
  assert.deepEqual(value(page.gateways.map(g => g.id)), ['desktop', 'remote'])
  f.writeHiddenGateways(['remote'])
  assert.deepEqual(value(f.readHiddenGateways()), ['remote'])
})

test('every messaging source has a brand icon; unknown ones fall back to a glyph', () => {
  const f = fixture()
  for (const source of ['telegram', 'signal', 'discord', 'whatsapp', 'ticktick']) {
    const el = f.SourceIcon({ source })
    assert.equal(el.type, 'svg', source)
    assert.equal(el.props.viewBox, '0 0 24 24')
    assert.ok(el.props.children.props.d.length > 20, source)
    assert.match(el.props.style.fill, /^#[0-9A-Fa-f]{6}$/)
  }
  assert.equal(f.SourceIcon({ source: 'ticktick' }).props.style.fill, '#4772FA')
  const glyph = f.SourceIcon({ source: 'cron' })
  assert.equal(glyph.type, 'Codicon')
  assert.equal(glyph.props.name, 'clock')
  assert.equal(f.SourceIcon({ source: 'nonsense' }).props.name, 'comment-discussion')
})


// ── three panels: sources / gateways / profiles ──────────────────────────────
test('the source panel shows the brand icons and only source rows', () => {
  const f = fixture()
  const toggled = []
  const panel = f.FilterPanel({ kind: 'sources', hidden: ['ticktick'], seen: ['gui'], onToggle: x => toggled.push(x), onReset() {} })
  assert.equal(panel.props['data-all-sessions-filter'], 'sources')
  const rows = panel.props.children.slice(1)
  const bySource = Object.fromEntries(rows.map(l => [l.props.children[0].props['data-source'], l]))
  assert.equal(bySource.ticktick.props.children[0].props.checked, false)
  assert.equal(bySource.gui.props.children[0].props.checked, true)
  // The panel renders <SourceIcon>, so run it to see what lands in the row.
  const iconEl = bySource.telegram.props.children[1]
  const svg = iconEl.type(iconEl.props)
  assert.equal(svg.type, 'svg')
  assert.equal(svg.props.style.fill, '#26A5E4')
  bySource.ticktick.props.children[0].props.onChange()
  assert.deepEqual(toggled, ['ticktick'])
})

test('the gateways panel lists gateways only', () => {
  const f = fixture()
  const panel = f.FilterPanel({ kind: 'gateways', hidden: [], seen: [], onToggle() {}, onReset() {},
    gateways: [{ id: 'local', label: 'This device' }, { id: 'dvm', label: 'dvm' }], hiddenGateways: ['dvm'], onToggleGateway() {} })
  assert.equal(panel.props['data-all-sessions-filter'], 'gateways')
  const boxes = panel.props.children.slice(1).map(l => l.props.children[0].props)
  assert.deepEqual(value(boxes.map(b => [b['data-gateway'], b.checked])), [['local', true], ['dvm', false]])
  assert.equal(boxes.filter(b => b['data-source']).length, 0)
})

test('the profiles panel lists profiles and the choice persists', () => {
  const f = fixture()
  const toggled = []
  const panel = f.FilterPanel({ kind: 'profiles', hidden: [], seen: [], onToggle() {}, onReset() {},
    profiles: [{ id: 'default', label: 'default (12)' }, { id: 'cyber', label: 'cyber (3)' }],
    hiddenProfiles: ['cyber'], onToggleProfile: x => toggled.push(x) })
  assert.equal(panel.props['data-all-sessions-filter'], 'profiles')
  const boxes = panel.props.children.slice(1).map(l => l.props.children[0].props)
  assert.deepEqual(value(boxes.map(b => [b['data-profile'], b.checked])), [['default', true], ['cyber', false]])
  boxes[1].onChange()
  assert.deepEqual(toggled, ['cyber'])
  assert.deepEqual(value(f.readHiddenProfiles()), [])
  f.writeHiddenProfiles(['cyber'])
  assert.deepEqual(value(f.readHiddenProfiles()), ['cyber'])
})

test('loadSessions lists the profiles its rows belong to', async () => {
  const f = fixture({ rows: { desktop: [], remote: [chat('a', 'telegram', 5)] } })
  const page = await f.loadSessions(100, [], { roster: false })
  assert.deepEqual(value(page.profiles.map(p => p.id)), ['default'])
})

test('header has a button per panel, and only one panel opens at a time', () => {
  for (const kind of ['gateways', 'sources', 'profiles']) assert.match(source, new RegExp(`togglePanel\\('${kind}'\\)`))
  assert.match(source, /setPanel\(current => \(current === kind \? null : kind\)\)/)
})

test('filter rows show a count beside the label', () => {
  const f = fixture()
  const panel = f.FilterPanel({ kind: 'sources', hidden: [], seen: [], onToggle() {}, onReset() {},
    counts: { telegram: 20 } })
  const row = panel.props.children.slice(1).find(l => l.props.children[0].props['data-source'] === 'telegram')
  assert.equal(row.props.children[2].props.children, 'Telegram', 'label')
  assert.equal(row.props.children[3].props.children, 20, 'count')
  const none = f.FilterPanel({ kind: 'sources', hidden: [], seen: [], onToggle() {}, onReset() {} })
  const row2 = none.props.children.slice(1).find(l => l.props.children[0].props['data-source'] === 'telegram')
  assert.equal(row2.props.children[3], null)
})

// ── search ───────────────────────────────────────────────────────────────────
test('search asks each gateway for full-text hits and dedupes lineages', async () => {
  const f = fixture()
  const calls = []
  f.setApi(async request => {
    if (!request.path.includes('/api/sessions/search')) throw new Error('unexpected ' + request.path)
    const q = new URL(request.path, 'http://x.invalid').searchParams
    assert.equal(q.get('q'), 'tadeem')
    assert.equal(q.get('profile'), 'default')
    return request.connectionId === 'remote'
      ? { results: [{ session_id: 's1', title: 'Same chat', source: 'telegram', last_active: 30, snippet: 'tadeem' }] }
      : { results: [{ session_id: 's1', title: 'Same chat', source: 'telegram', last_active: 30, snippet: 'tadeem' },
        { session_id: 's2', title: 'Other', source: 'desktop', last_active: 10, snippet: 'tadeem' }] }
  })
  const hits = await f.searchAll('tadeem')
  assert.deepEqual(value(hits.map(h => h.id)), ['s1', 's2'], 'newest first, one row per conversation')
  assert.equal(hits[0].route.connectionId, 'desktop')
  assert.equal(hits[0].fromSearch, true)
})

test('search skips a gateway that does not answer, and can hide sources', async () => {
  const f = fixture()
  f.setApi(async request => {
    if (request.connectionId === 'remote') return new Promise(() => {})
    const q = new URL(request.path, 'http://x.invalid').searchParams
    assert.equal(q.get('exclude_sources'), 'oneshot,ticktick')
    return { results: [{ session_id: 'ok', title: 't', source: 'desktop', last_active: 5 }] }
  })
  const hits = await f.searchAll('x', ['oneshot', 'ticktick'], { routeTimeoutMs: 60 })
  assert.deepEqual(value(hits.map(h => h.id)), ['ok'])
})

test('local matching covers title, snippet, source and profile', () => {
  const f = fixture()
  const row = { ...chat('r', 'telegram', 5, { title: 'Port Ejada TPRM', preview: 'taqeem portal' }), key: 'k', route: remote }
  assert.equal(f.matchesQuery(row, 'ejada'), true)
  assert.equal(f.matchesQuery(row, 'TAQEEM'), true)
  assert.equal(f.matchesQuery(row, 'telegram'), true)
  assert.equal(f.matchesQuery(row, 'default'), true)
  assert.equal(f.matchesQuery(row, 'rsaf'), false)
})

test('the pane has a search field above the list', () => {
  assert.match(source, /data-all-sessions-search/)
  assert.match(source, /placeholder: 'Search sessions…'/)
  assert.match(source, /SEARCH_DEBOUNCE_MS = 250/)
})

// ── shortcuts, order, archived, profile avatars ──────────────────────────────
test('plain click opens, shift-click pins, alt+shift-click archives', async () => {
  const f = fixture({ rows: { desktop: [], remote: [chat('r1', 'telegram', 5)] } })
  const row = { ...chat('r1', 'telegram', 5), key: 'k', route: remote, bot: { name: 'dvm' } }

  await f.SessionRow({ row, active: false }).props.onClick({})
  assert(f.calls.some(c => Array.isArray(c) && c[0] === 'r1'), 'opened')

  const flush = () => new Promise(resolve => setImmediate(resolve))
  await f.SessionRow({ row, active: false }).props.onClick({ shiftKey: true, preventDefault() {} })
  await flush(); await flush()
  const pin = f.calls.filter(c => c && c.method === 'PATCH').at(-1)
  assert.equal(pin.body.pinned, true)

  await f.SessionRow({ row, active: false }).props.onClick({ shiftKey: true, altKey: true, preventDefault() {} })
  await flush(); await flush(); await flush()
  const archive = f.calls.filter(c => c && c.method === 'PATCH').at(-1)
  assert.equal(archive.body.archived, true)

  await f.SessionRow({ row: { ...row, pinned: true }, active: false }).props.onClick({ shiftKey: true, preventDefault() {} })
  await flush(); await flush()
  assert.equal(f.calls.filter(c => c && c.method === 'PATCH').at(-1).body.pinned, false, 'shift-click unpins a pin')
})

test('the subtitle reads source, then gateway', () => {
  const f = fixture()
  const el = f.SessionRow({ row: { ...chat('r', 'telegram', 5), key: 'k', route: remote, bot: { name: 'dvm' } }, active: false })
  const column = el.props.children.find(c => c?.type === 'span' && String(c.props.className).includes('flex-col'))
  const subtitle = column.props.children[1]
  assert.equal(subtitle.props.children[1].props.children, 'Telegram · dvm')
  assert.equal(subtitle.props.children[0].type, f.SourceIcon, 'icon first')
})

test('archived sessions are filtered out of both the list and search hits', () => {
  assert.match(source, /!row\.archived && !hiddenGateways/)
  assert.match(source, /filter\(row => !row\.archived\)/)
  assert.match(source, /archived: 'exclude'/)
})

test('the profile panel shows the profile avatar component', () => {
  const f = fixture()
  const panel = f.FilterPanel({ kind: 'profiles', hidden: [], seen: [], onToggle() {}, onReset() {},
    profiles: [{ id: 'default', label: 'default', route: remote }], hiddenProfiles: [], onToggleProfile() {} })
  const row = panel.props.children.slice(1)[0]
  const icon = row.props.children[1]
  assert.equal(icon.type, f.ProfileIcon, 'the avatar component, not a fixed glyph')
  assert.equal(icon.props.profile.id, 'default')
})
