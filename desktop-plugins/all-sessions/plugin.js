import {
  ackStoredSessionId, Button, Codicon, ConfirmDialog, ContextMenu, ContextMenuContent, ContextMenuItem,
  ContextMenuSeparator, ContextMenuTrigger, Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, host,
  Input, markSessionUnreadFinished, PALETTE_AREA, queryClient, SessionStatusDot, useQuery, useValue
} from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'all-sessions'
const PANE = `${ID}:pane`
const PAGE_SIZE = 100
// Auto-refresh: fast while anything is running so the glow tracks the turn,
// slower when everything is idle. Paused while the window is hidden.
const REFRESH_BUSY_MS = 4_000
const REFRESH_IDLE_MS = 10_000
// A backend activity stamp older than this is a turn that died without
// clearing its label, not a running one.
const WORKING_FRESH_S = 600
// A gateway that is asleep must not hold the whole list: each route gets this
// long, and an unresponsive gateway falls back to its last-known rows.
const ROUTE_TIMEOUT_MS = 2_500
// Last page per (route, filter, limit) so a slow or asleep gateway still shows
// what it had, and remounting the tab paints instantly.
const lastRouteSnapshots = new Map()
const lastResults = new Map()

function withTimeout(promise, ms) {
  let timer
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('gateway did not answer in time')), ms) })
  ])
}
const LS = `hermes.plugin.${ID}.`
const connOf = route => route?.connectionId || 'local'
const routeKey = route => JSON.stringify([route.connectionId, route.targetProfile || route.profile])
const activity = session => Number(session.last_active || session.started_at) || 0
const AVATAR_DATA = /^data:image\/(?:png|jpeg|webp|gif);base64,/i
const PLATFORMS = Object.freeze({
  cli: 'CLI', discord: 'Discord', slack: 'Slack', telegram: 'Telegram',
  tui: 'TUI', web: 'Web', webchat: 'Web', whatsapp: 'WhatsApp',
  desktop: 'Desktop', api: 'API', cron: 'Scheduled', signal: 'Signal', ticktick: 'TickTick',
  oneshot: 'One-shot', gui: 'GUI', local: 'Local', api_server: 'API', webhook: 'Webhook', unknown: 'Other'
})

// ── source filter ───────────────────────────────────────────────────────────
// Hidden by default: one-shot runs and TickTick task threads. Stored per window.
const DEFAULT_HIDDEN = Object.freeze(['oneshot', 'ticktick', 'cron'])
// Always offered in the filter even before a row of that kind has loaded.
const KNOWN_SOURCES = Object.freeze(['desktop', 'telegram', 'discord', 'signal', 'ticktick', 'cron', 'oneshot', 'cli', 'tui'])
const sourceKey = source => (typeof source === 'string' && source.trim() ? source.trim().toLowerCase() : 'unknown')

function readHidden() {
  try {
    const raw = localStorage.getItem(`${LS}hiddenSources`)
    const parsed = raw ? JSON.parse(raw) : null
    if (Array.isArray(parsed) && parsed.every(v => typeof v === 'string')) return parsed
  } catch { /* fall through */ }
  return [...DEFAULT_HIDDEN]
}

function writeHidden(list) {
  try { localStorage.setItem(`${LS}hiddenSources`, JSON.stringify(list)) } catch { /* in-memory only */ }
}

function readHiddenGateways() {
  try {
    const raw = localStorage.getItem(`${LS}hiddenGateways`)
    const parsed = raw ? JSON.parse(raw) : null
    if (Array.isArray(parsed) && parsed.every(v => typeof v === 'string')) return parsed
  } catch { /* fall through */ }
  return []
}

function writeHiddenGateways(list) {
  try { localStorage.setItem(`${LS}hiddenGateways`, JSON.stringify(list)) } catch { /* in-memory only */ }
}

// ── source icons ────────────────────────────────────────────────────────────
// Brand marks (Simple Icons paths, bundled here because a desktop plugin can
// only import '@hermes/plugin-sdk' and react). Anything without a brand mark
// falls back to an app glyph, so every source still reads at a glance.
const ICONS = {
  bluebubbles: { color: '#000000', d: 'M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701' },
  discord: { color: '#5865F2', d: 'M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z' },
  email: { color: '#EA4335', d: 'M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z' },
  homeassistant: { color: '#18BCF2', d: 'M22.939 10.627 13.061.749a1.505 1.505 0 0 0-2.121 0l-9.879 9.878C.478 11.21 0 12.363 0 13.187v9c0 .826.675 1.5 1.5 1.5h9.227l-4.063-4.062a2.034 2.034 0 0 1-.664.113c-1.13 0-2.05-.92-2.05-2.05s.92-2.05 2.05-2.05 2.05.92 2.05 2.05c0 .233-.041.456-.113.665l3.163 3.163V9.928a2.05 2.05 0 0 1-1.15-1.84c0-1.13.92-2.05 2.05-2.05s2.05.92 2.05 2.05a2.05 2.05 0 0 1-1.15 1.84v8.127l3.146-3.146A2.051 2.051 0 0 1 18 12.239c1.13 0 2.05.92 2.05 2.05s-.92 2.05-2.05 2.05c-.25 0-.488-.047-.709-.13L12.9 20.602v3.088h9.6c.825 0 1.5-.675 1.5-1.5v-9c0-.825-.477-1.977-1.061-2.561z' },
  matrix: { color: '#000000', d: 'M.632.55v22.9H2.28V24H0V0h2.28v.55zm7.043 7.26v1.157h.033c.309-.443.683-.784 1.117-1.024.433-.245.936-.365 1.5-.365.54 0 1.033.107 1.481.314.448.208.785.582 1.02 1.108.254-.374.6-.706 1.034-.992.434-.287.95-.43 1.546-.43.453 0 .872.056 1.26.167.388.11.716.286.993.53.276.245.489.559.646.951.152.392.23.863.23 1.417v5.728h-2.349V11.52c0-.286-.01-.559-.032-.812a1.755 1.755 0 0 0-.18-.66 1.106 1.106 0 0 0-.438-.448c-.194-.11-.457-.166-.785-.166-.332 0-.6.064-.803.189a1.38 1.38 0 0 0-.48.499 1.946 1.946 0 0 0-.231.696 5.56 5.56 0 0 0-.06.785v4.768h-2.35v-4.8c0-.254-.004-.503-.018-.752a2.074 2.074 0 0 0-.143-.688 1.052 1.052 0 0 0-.415-.503c-.194-.125-.476-.19-.854-.19-.111 0-.259.024-.439.074-.18.051-.36.143-.53.282-.171.138-.319.337-.439.595-.12.259-.18.6-.18 1.02v4.966H5.46V7.81zm15.693 15.64V.55H21.72V0H24v24h-2.28v-.55z' },
  mattermost: { color: '#0058CC', d: 'M12.081 0C7.048-.034 2.339 3.125.637 8.153c-2.125 6.276 1.24 13.086 7.516 15.21 6.276 2.125 13.086-1.24 15.21-7.516 1.727-5.1-.172-10.552-4.311-13.557l.126 2.547c2.065 2.282 2.88 5.512 1.852 8.549-1.534 4.532-6.594 6.915-11.3 5.321-4.708-1.593-7.28-6.559-5.745-11.092 1.031-3.046 3.655-5.121 6.694-5.67l1.642-1.94A4.87 4.87 0 0 0 12.08 0zm3.528 1.094a.284.284 0 0 0-.123.024l-.004.001a.33.33 0 0 0-.109.071c-.145.142-.657.828-.657.828L13.6 3.4l-1.3 1.585-2.232 2.776s-1.024 1.278-.798 2.851c.226 1.574 1.396 2.34 2.304 2.648.907.307 2.302.408 3.438-.704 1.135-1.112 1.098-2.75 1.098-2.75l-.087-3.56-.07-2.05-.047-1.775s.01-.856-.02-1.057a.33.33 0 0 0-.035-.107l-.006-.012-.007-.011a.277.277 0 0 0-.229-.14z' },
  qqbot: { color: '#1EBAFC', d: 'M21.395 15.035a40 40 0 0 0-.803-2.264l-1.079-2.695c.001-.032.014-.562.014-.836C19.526 4.632 17.351 0 12 0S4.474 4.632 4.474 9.241c0 .274.013.804.014.836l-1.08 2.695a39 39 0 0 0-.802 2.264c-1.021 3.283-.69 4.643-.438 4.673.54.065 2.103-2.472 2.103-2.472 0 1.469.756 3.387 2.394 4.771-.612.188-1.363.479-1.845.835-.434.32-.379.646-.301.778.343.578 5.883.369 7.482.189 1.6.18 7.14.389 7.483-.189.078-.132.132-.458-.301-.778-.483-.356-1.233-.646-1.846-.836 1.637-1.384 2.393-3.302 2.393-4.771 0 0 1.563 2.537 2.103 2.472.251-.03.581-1.39-.438-4.673' },
  signal: { color: '#3B45FD', d: 'M12 0q-.934 0-1.83.139l.17 1.111a11 11 0 0 1 3.32 0l.172-1.111A12 12 0 0 0 12 0M9.152.34A12 12 0 0 0 5.77 1.742l.584.961a10.8 10.8 0 0 1 3.066-1.27zm5.696 0-.268 1.094a10.8 10.8 0 0 1 3.066 1.27l.584-.962A12 12 0 0 0 14.848.34M12 2.25a9.75 9.75 0 0 0-8.539 14.459c.074.134.1.292.064.441l-1.013 4.338 4.338-1.013a.62.62 0 0 1 .441.064A9.7 9.7 0 0 0 12 21.75c5.385 0 9.75-4.365 9.75-9.75S17.385 2.25 12 2.25m-7.092.068a12 12 0 0 0-2.59 2.59l.909.664a11 11 0 0 1 2.345-2.345zm14.184 0-.664.909a11 11 0 0 1 2.345 2.345l.909-.664a12 12 0 0 0-2.59-2.59M1.742 5.77A12 12 0 0 0 .34 9.152l1.094.268a10.8 10.8 0 0 1 1.269-3.066zm20.516 0-.961.584a10.8 10.8 0 0 1 1.27 3.066l1.093-.268a12 12 0 0 0-1.402-3.383M.138 10.168A12 12 0 0 0 0 12q0 .934.139 1.83l1.111-.17A11 11 0 0 1 1.125 12q0-.848.125-1.66zm23.723.002-1.111.17q.125.812.125 1.66c0 .848-.042 1.12-.125 1.66l1.111.172a12.1 12.1 0 0 0 0-3.662M1.434 14.58l-1.094.268a12 12 0 0 0 .96 2.591l-.265 1.14 1.096.255.36-1.539-.188-.365a10.8 10.8 0 0 1-.87-2.35m21.133 0a10.8 10.8 0 0 1-1.27 3.067l.962.584a12 12 0 0 0 1.402-3.383zm-1.793 3.848a11 11 0 0 1-2.345 2.345l.664.909a12 12 0 0 0 2.59-2.59zm-19.959 1.1L.357 21.48a1.8 1.8 0 0 0 2.162 2.161l1.954-.455-.256-1.095-1.953.455a.675.675 0 0 1-.81-.81l.454-1.954zm16.832 1.769a10.8 10.8 0 0 1-3.066 1.27l.268 1.093a12 12 0 0 0 3.382-1.402zm-10.94.213-1.54.36.256 1.095 1.139-.266c.814.415 1.683.74 2.591.961l.268-1.094a10.8 10.8 0 0 1-2.35-.869zm3.634 1.24-.172 1.111a12.1 12.1 0 0 0 3.662 0l-.17-1.111q-.812.125-1.66.125a11 11 0 0 1-1.66-.125' },
  telegram: { color: '#26A5E4', d: 'M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z' },
  ticktick: { color: '#4772FA', d: 'M20.3 5.7a1 1 0 0 1 0 1.4l-9.6 9.6a1 1 0 0 1-1.4 0L4.7 12a1 1 0 1 1 1.4-1.4l3.9 3.9 8.9-8.9a1 1 0 0 1 1.4.1z' },
  weixin: { color: '#07C160', d: 'M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z' },
  whatsapp: { color: '#25D366', d: 'M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z' },
}
const GLYPHS = {
  cron: 'clock', desktop: 'device-desktop', cli: 'terminal', tui: 'terminal',
  oneshot: 'zap', gui: 'window', local: 'home', webhook: 'link', api: 'globe', api_server: 'globe'
}

function SourceIcon({ source, className = '' }) {
  const key = sourceKey(source)
  const icon = ICONS[key]
  if (icon) {
    return jsx('svg', {
      'aria-hidden': true, viewBox: '0 0 24 24', className: `size-3 shrink-0 ${className}`,
      style: { fill: icon.color }, children: jsx('path', { d: icon.d })
    })
  }
  return jsx(Codicon, { name: GLYPHS[key] || 'comment-discussion', size: '0.7rem', className })
}

function readHiddenProfiles() {
  try {
    const raw = localStorage.getItem(`${LS}hiddenProfiles`)
    const parsed = raw ? JSON.parse(raw) : null
    if (Array.isArray(parsed) && parsed.every(v => typeof v === 'string')) return parsed
  } catch { /* fall through */ }
  return []
}

function writeHiddenProfiles(list) {
  try { localStorage.setItem(`${LS}hiddenProfiles`, JSON.stringify(list)) } catch { /* in-memory only */ }
}

function sourceLabel(source) {
  const key = typeof source === 'string' ? source.toLowerCase() : ''
  return (Object.hasOwn(PLATFORMS, key) ? PLATFORMS[key] : key) || 'Chat'
}

// ── live state ──────────────────────────────────────────────────────────────
/** Running on its gateway right now: the agent stamps a mid-turn activity label
 *  and clears it when the turn ends. Works for Telegram/TickTick turns this
 *  window never sees, unlike the in-window busy flags. */
function isWorking(row, nowS = Date.now() / 1000) {
  const label = typeof row.last_activity_description === 'string' ? row.last_activity_description.trim() : ''
  const at = Number(row.last_activity_at) || 0
  return Boolean(label) && !row.ended_at && at > 0 && nowS - at < WORKING_FRESH_S
}

function readSeen() {
  try {
    const raw = localStorage.getItem(`${LS}seen`)
    const parsed = raw ? JSON.parse(raw) : null
    if (parsed && typeof parsed === 'object' && Number.isFinite(parsed.baseline)) return parsed
  } catch { /* fall through */ }
  // First run: everything already there counts as read.
  return { baseline: Date.now() / 1000, ids: {} }
}

let seen = null
const seenState = () => (seen ??= readSeen())

function saveSeen(liveKeys) {
  const state = seenState()
  const keys = Object.keys(state.ids)
  if (keys.length > 3000 && liveKeys) {
    for (const key of keys) if (!liveKeys.has(key)) delete state.ids[key]
  }
  try { localStorage.setItem(`${LS}seen`, JSON.stringify(state)) } catch { /* in-memory only */ }
}

/** Mark a row read up to its current activity (opened, or focused right now). */
function markSeen(row) {
  const state = seenState()
  const at = activity(row)
  if ((state.ids[row.key] ?? 0) < at) state.ids[row.key] = at
}

/** Something new arrived that the user hasn't opened: the backend's own read
 *  watermark says so, or activity moved past the last time it was opened
 *  here (gateway chats are never "opened" until clicked, so the backend
 *  watermark alone stays silent on them). */
function isUnread(row) {
  if (row.working) return false
  if (row.unread === true) return true
  // Scheduled runs finish unwatched by design; the app's own badge skips them too.
  if (row.source === 'cron' || row.source === 'subagent') return false
  const state = seenState()
  return activity(row) > Math.max(state.ids[row.key] ?? 0, state.baseline) + 1
}

const marked = new Set()

/** Paint through the app's own unread store so the dot matches core's. Runs in
 *  an effect, never during render: the store notifies other components. */
function syncUnread(rows, focused) {
  const live = new Set()
  for (const row of rows) {
    const profile = row.route.targetProfile || row.route.profile
    live.add(row.key)
    if (focused(row)) markSeen(row)
    try {
      if (row.unreadNow && !marked.has(row.key)) {
        markSessionUnreadFinished(row.id, profile)
        marked.add(row.key)
      } else if (!row.unreadNow && marked.has(row.key)) {
        ackStoredSessionId(row.id, profile)
        marked.delete(row.key)
      }
    } catch { /* the store is cosmetic: never fail the list over it */ }
  }
  saveSeen(live)
}

async function listRoute(route, limit, hidden = []) {
  const profile = route.targetProfile || route.profile
  const sessions = new Map()
  let offset = 0
  let total


  // The built-in bridge's named-profile read is pinned to just this gateway.
  // Unlike the RPC summary it supplies last_active and a real pagination cursor.
  while (offset < limit) {
    const size = Math.min(100, limit - offset)
    const query = new URLSearchParams({
      profile, limit: String(size), offset: String(offset), min_messages: '0', archived: 'exclude', order: 'recent'
    })
    if (hidden.length) query.set('exclude_sources', hidden.join(','))
    const page = await window.hermesDesktop.api({
      connectionId: route.connectionId,
      path: `/api/profiles/sessions?${query}`,
      method: 'GET',
      timeoutMs: 20_000
    })
    if (!Array.isArray(page?.sessions) || !Number.isInteger(page.total) || page.total < 0) {
      throw new Error('Unexpected session list response')
    }
    if (page.errors?.length || page.profiles_failed?.[profile] || page.storage?.[profile] === 'corrupt') {
      throw new Error('The bot’s session history is unavailable')
    }
    if (page.offset !== offset || page.sessions.some(row => row.connection_id && row.connection_id !== route.connectionId)) {
      throw new Error('The gateway returned an unexpected session page')
    }
    total = page.total
    const rows = page.sessions.slice(0, size) // ignore out-of-window pinned extras
    // Some gateways count hidden Bot Mode chats in total even though the
    // visible listing excludes them. Keep a short terminal page rather than
    // dropping the entire bot. An empty first page with a claimed count still
    // fails closed, as does a short page before the claimed end.
    if (rows.length < Math.min(size, Math.max(0, total - offset)) &&
        (offset + size < total || (offset === 0 && rows.length === 0))) {
      throw new Error('The gateway returned an incomplete session page')
    }
    for (const row of rows) {
      if (typeof row.id !== 'string' || !row.id || (row.profile && row.profile !== profile)) {
        throw new Error('The gateway returned a row for an unexpected bot')
      }
      sessions.set(row.id, { ...row, route, key: JSON.stringify([routeKey(route), row.id]) })
    }
    offset += size
    if (offset >= total) break
  }

  return { rows: [...sessions.values()], older: offset < total }
}

async function loadSessions(limit, hidden = [], options = {}) {
  const routeTimeout = options.routeTimeoutMs ?? ROUTE_TIMEOUT_MS
  // The roster only supplies names and avatars: never let it delay the rows.
  const [routes, roster] = await Promise.all([
    host.profileRoutes(),
    options.roster === false ? null : withTimeout(host.agents(), 1_500).catch(() => null)
  ])
  // Aliases pointing at the same bot can share a backend store. Never dedupe by
  // profile name or session id alone: those can both repeat on another gateway.
  const unique = new Map()
  for (const route of routes) {
    const key = routeKey(route)
    if (!unique.has(key) || route.profile === route.targetProfile) unique.set(key, route)
  }
  const routesByGateway = new Set(routes.map(route => route.connectionId))
  const gateways = new Map((roster?.sources ?? []).map(source => [source.connectionId, source]))
  const agents = new Map((roster?.agents ?? []).map(agent => [
    `${agent.connectionId}\0${agent.profile}`, agent
  ]))
  const issues = []
  for (const source of gateways.values()) {
    if (!routesByGateway.has(source.connectionId) && source.reachable !== true) {
      issues.push({ key: source.connectionId, label: source.label || 'Gateway' })
    }
  }

  const queue = [...unique.entries()].entries()
  const results = []
  const usedRoutes = []
  // Bound simultaneous background gateway requests; a route failure never
  // discards good rows from other gateways.
  await Promise.all(Array.from({ length: Math.min(6, unique.size) }, async () => {
    for (const [index, [key, route]] of queue) {
      const agent = agents.get(`${route.connectionId}\0${route.profile}`)
      const meta = agent?.profileMetadata
      const bot = {
        route, key,
        name: meta?.ui_meta?.['hermes-bots']?.title || meta?.display_name || meta?.title || agent?.handle || route.profile,
        gateway: gateways.get(route.connectionId)?.label || agent?.connectionLabel || '',
        image: meta?.ui_meta?.['hermes-bots']?.image
      }
      const snapshotKey = `${key}|${hidden.join(',')}|${limit}`
      try {
        const page = await withTimeout(listRoute(route, limit, hidden), routeTimeout)
        results[index] = { ...page, bot }
        usedRoutes[index] = route
        lastRouteSnapshots.set(snapshotKey, page)
      } catch (error) {
        const stale = lastRouteSnapshots.get(snapshotKey)
        if (stale) {
          results[index] = { ...stale, bot }
          usedRoutes[index] = route
        }
        issues.push({ ...bot, stale: Boolean(stale), reason: String(error?.message ?? error) })
      }
    }
  }))
  const hiddenSet = new Set(hidden)
  void usedRoutes
  // Belt and braces: an older gateway that ignores exclude_sources still can't show them.
  const rows = results.flatMap(result => result.rows.map(row => ({ ...row, bot: result.bot })))
    .filter(row => !hiddenSet.has(sourceKey(row.source)))
  rows.sort((a, b) => activity(b) - activity(a) || b.started_at - a.started_at || a.key.localeCompare(b.key))
  const nowS = Date.now() / 1000
  for (const row of rows) row.working = isWorking(row, nowS)
  // Every gateway the rows can come from, for the header's gateway filter.
  const gatewayLabels = new Map()
  for (const route of routes) {
    const id = connOf(route)
    gatewayLabels.set(id, gateways.get(id)?.label || (id === 'local' ? 'This device' : id))
  }
  for (const issue of issues) {
    if (issue.key && !gatewayLabels.has(issue.key)) gatewayLabels.set(issue.key, issue.label || issue.key)
  }
  const gatewayList = [...gatewayLabels.entries()].map(([id, label]) => ({ id, label }))
    .sort((a, b) => (a.id === 'local' ? -1 : b.id === 'local' ? 1 : a.label.localeCompare(b.label)))
  // Profiles the rows belong to, for the profile filter.
  const profileNames = new Map()
  for (const route of routes) {
    const name = route.targetProfile || route.profile
    if (name) profileNames.set(name, 0)
  }
  for (const row of rows) {
    const name = row.profile || row.route.targetProfile || row.route.profile
    if (name) profileNames.set(name, (profileNames.get(name) || 0) + 1)
  }
  const profileRoute = new Map()
  for (const route of routes) {
    const name = route.targetProfile || route.profile
    if (name && !profileRoute.has(name)) profileRoute.set(name, route)
  }
  const profileList = [...profileNames.entries()].filter(([name]) => name)
    .sort((a, b) => (a[0] === 'default' ? -1 : b[0] === 'default' ? 1 : a[0].localeCompare(b[0])))
    .map(([id, count]) => ({ id, label: count ? `${id} (${count})` : id, route: profileRoute.get(id) || null }))
  const page = { rows, issues, gateways: gatewayList, profiles: profileList,
    hasOlder: rows.length > limit || results.some(result => result.older) }
  lastResults.set(JSON.stringify([limit, hidden]), page)
  return page
}

const SEARCH_DEBOUNCE_MS = 250
const SEARCH_LIMIT = 20

/** Local match over the rows already loaded: title, preview, source, bot, profile. */
function matchesQuery(row, query) {
  const q = query.toLowerCase()
  return [row.title, row.preview, row.source, sourceLabel(row.source), row.bot?.name,
    row.route?.targetProfile || row.route?.profile].some(v => typeof v === 'string' && v.toLowerCase().includes(q))
}

/** Full-text search on one route (the loaded page is only the recent slice). */
async function searchRoute(route, query, hidden) {
  const profile = route.targetProfile || route.profile
  const params = new URLSearchParams({ q: query, limit: String(SEARCH_LIMIT), profile })
  if (hidden.length) params.set('exclude_sources', hidden.join(','))
  const res = await window.hermesDesktop.api({
    connectionId: route.connectionId, method: 'GET',
    path: `/api/sessions/search?${params.toString()}`, timeoutMs: 8_000
  })
  return (res?.results ?? []).filter(hit => typeof hit?.session_id === 'string').map(hit => ({
    id: hit.session_id,
    title: hit.title || hit.snippet || '',
    preview: hit.snippet || '',
    source: hit.source || '',
    profile,
    last_active: Number(hit.last_active || hit.session_started) || 0,
    archived: Boolean(hit.archived),
    route,
    key: JSON.stringify([routeKey(route), hit.session_id]),
    fromSearch: true
  }))
}

/** Search every gateway/profile this window can reach, best effort per route. */
async function searchAll(query, hidden = [], options = {}) {
  const routeTimeout = options.routeTimeoutMs ?? 3_000
  const routes = await host.profileRoutes()
  const unique = new Map()
  for (const route of routes) unique.set(routeKey(route), route)
  const seen = new Set()
  const hits = []
  await Promise.all([...unique.values()].map(async route => {
    try {
      for (const hit of await withTimeout(searchRoute(route, query, hidden), routeTimeout)) {
        if (seen.has(hit.id)) continue
        seen.add(hit.id)
        hits.push(hit)
      }
    } catch { /* a sleeping gateway just contributes no hits */ }
  }))
  hits.sort((a, b) => b.last_active - a.last_active)
  return hits
}

async function loadAvatar(bot) {
  if (typeof bot.image === 'string' && AVATAR_DATA.test(bot.image)) return bot.image
  const reply = await host.requestProfile(bot.route, 'profiles.get_asset', {
    name: bot.route.targetProfile || bot.route.profile,
    asset: 'avatar'
  }, 12_000)
  return reply?.found && typeof reply.data === 'string' && AVATAR_DATA.test(reply.data) ? reply.data : null
}

function Avatar({ bot }) {
  const q = useQuery({
    queryKey: [ID, 'avatar', bot.key], queryFn: () => loadAvatar(bot), staleTime: 300_000, retry: false
  })
  const [broken, setBroken] = useState(null)
  return jsx('span', {
    className: 'flex shrink-0 items-center justify-center overflow-hidden rounded-full text-(--ui-text-secondary)',
    style: { width: 24, height: 24, background: 'var(--chrome-action-hover)' },
    'aria-hidden': true,
    children: q.data && broken !== q.data ? jsx('img', {
      src: q.data, alt: '', loading: 'lazy', decoding: 'async',
      'data-bot-avatar': true, onError: () => setBroken(q.data),
      style: { width: '100%', height: '100%', objectFit: 'cover' }
    }) : Array.from(bot.name.trim())[0]?.toUpperCase() || '?'
  })
}

function relativeAge(seconds) {
  if (!seconds) return ''
  const then = seconds > 1e12 ? seconds : seconds * 1000
  const mins = Math.max(0, Math.floor((Date.now() - then) / 60_000))
  if (!mins) return 'now'
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

function openRow({ id, route }) {
  return host.openSession(id, {
    route, profile: route.profile, intent: 'in-place', keepAllProfilesScope: true
  }).catch(() => host.notify({ kind: 'error', message: 'Could not open this session on its gateway.' }))
}

// ── row actions (same REST edits the core sidebar makes) ───────────────────
function newRequestId() {
  try { return crypto.randomUUID() } catch { return `${Date.now()}-${Math.random().toString(16).slice(2)}` }
}

/** One fenced edit on the row's OWN gateway: read the session's revision, then
 *  PATCH/DELETE with it, exactly like the app's mutateSessionHttp. */
async function mutateRow(row, method, payload = {}) {
  const profile = row.route.targetProfile || row.route.profile
  const path = `/api/sessions/${encodeURIComponent(row.id)}`
  const api = req => window.hermesDesktop.api({ connectionId: row.route.connectionId, timeoutMs: 20_000, ...req })
  let identity = {}
  try {
    const snap = await api({ path: `${path}/mutation-snapshot?profile=${encodeURIComponent(profile)}`, method: 'GET' })
    if (snap && snap.exists === false) throw new Error('This session no longer exists.')
    if (snap && Number.isInteger(snap.runtime_revision)) {
      identity = { request_id: newRequestId(), expected_revision: snap.runtime_revision,
        ...(Number.isInteger(snap.runtime_generation) ? { expected_generation: snap.runtime_generation } : {}) }
    }
  } catch (error) {
    if (/no longer exists/.test(String(error?.message))) throw error
    // An older gateway without the snapshot route takes the plain write.
  }
  if (method === 'DELETE') {
    const query = new URLSearchParams({ profile, ...Object.fromEntries(Object.entries(identity).map(([k, v]) => [k, String(v)])) })
    return api({ path: `${path}?${query}`, method: 'DELETE' })
  }
  return api({ path, method: 'PATCH', body: { ...payload, ...identity, profile } })
}

const refreshList = () => queryClient.invalidateQueries({ queryKey: [ID] })

async function runAction(label, fn) {
  try {
    await fn()
    await refreshList()
  } catch (error) {
    host.notify({ kind: 'error', message: `${label} failed: ${error?.message ?? error}` })
  }
}

const actions = {
  rename: (row, title) => runAction('Rename', () => mutateRow(row, 'PATCH', { title })),
  pin: (row, pinned) => runAction(pinned ? 'Pin' : 'Unpin', () => mutateRow(row, 'PATCH', { pinned })),
  archive: row => runAction('Archive', () => mutateRow(row, 'PATCH', { archived: true, pinned: false })),
  markUnread: row => runAction('Mark unread', () => mutateRow(row, 'PATCH', { unread: true })),
  markRead: row => {
    markSeen(row); saveSeen()
    return runAction('Mark read', () => mutateRow(row, 'PATCH', { unread: false }))
  },
  remove: row => runAction('Delete', () => mutateRow(row, 'DELETE'))
}

function RenameDialog({ row, onClose }) {
  const [title, setTitle] = useState(row?.title || '')
  useEffect(() => { setTitle(row?.title || '') }, [row?.key]) // eslint-disable-line react-hooks/exhaustive-deps
  const submit = event => {
    event?.preventDefault?.()
    const next = title.trim()
    if (next && next !== row.title) void actions.rename(row, next)
    onClose()
  }
  return jsx(Dialog, {
    open: Boolean(row), onOpenChange: open => { if (!open) onClose() },
    children: jsx(DialogContent, {
      children: jsxs('form', {
        onSubmit: submit, className: 'flex flex-col gap-3',
        children: [
          jsx(DialogHeader, { children: jsx(DialogTitle, { children: 'Rename session' }) }),
          jsx(Input, { autoFocus: true, value: title, onChange: e => setTitle(e.target.value), 'aria-label': 'Session title' }),
          jsx(DialogFooter, { children: [
            jsx(Button, { type: 'button', variant: 'ghost', onClick: onClose, children: 'Cancel' }, 'c'),
            jsx(Button, { type: 'submit', disabled: !title.trim(), children: 'Save' }, 's')
          ] })
        ]
      })
    })
  })
}

function RowMenu({ row, children, onRename, onDelete }) {
  const item = (icon, label, onSelect, extra = {}) => jsx(ContextMenuItem, {
    onSelect, ...extra,
    children: jsxs('span', { className: 'flex items-center gap-2', children: [jsx(Codicon, { name: icon, size: '0.8rem' }), label] })
  }, label)
  return jsxs(ContextMenu, {
    children: [
      jsx(ContextMenuTrigger, { asChild: true, children }),
      jsxs(ContextMenuContent, {
        children: [
          item('link-external', 'Open', () => void openAndRead(row)),
          item('edit', 'Rename…', () => onRename(row)),
          item(row.pinned ? 'pinned-dirty' : 'pin', row.pinned ? 'Unpin' : 'Pin', () => void actions.pin(row, !row.pinned)),
          row.unreadNow
            ? item('check', 'Mark as read', () => void actions.markRead(row))
            : item('circle-filled', 'Mark as unread', () => void actions.markUnread(row)),
          jsx(ContextMenuSeparator, {}, 'sep'),
          item('archive', 'Archive', () => void actions.archive(row)),
          item('trash', 'Delete…', () => onDelete(row), { className: 'text-(--ui-danger,#e5484d)' })
        ]
      })
    ]
  })
}

function openAndRead(row) {
  markSeen(row)
  saveSeen()
  if (marked.delete(row.key)) {
    try { ackStoredSessionId(row.id, row.route.targetProfile || row.route.profile) } catch { /* cosmetic */ }
  }
  row.unreadNow = false
  return openRow(row)
}

const muted = 'text-[0.6875rem] text-(--ui-text-tertiary)'

function SessionRow({ row, active, ...triggerProps }) {
  const title = row.title?.trim() || row.preview?.trim()?.slice(0, 100) || 'Untitled session'
  const platform = sourceLabel(row.source)
  const status = row.working ? 'Working' : row.unreadNow ? 'New reply' : ''
  const tooltip = [title, platform, row.bot.name, row.bot.gateway, status, '⇧ pin · ⌥⇧ archive']
    .filter(Boolean).join(' · ')
  return jsxs('button', {
    ...triggerProps,
    type: 'button', title: tooltip, 'aria-current': active || undefined,
    'data-slot': 'row-button', 'data-session-source': row.source || '',
    'data-working': row.working ? 'true' : undefined,
    'data-unread': row.unreadNow ? 'true' : undefined,
    className: 'relative flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-(--chrome-action-hover)',
    style: active ? { background: 'var(--chrome-action-hover)' } : undefined,
    onClick: event => {
      // ⇧ pins, ⌥⇧ archives (the core sidebar's own two shortcuts).
      if (event?.shiftKey && event?.altKey) { event.preventDefault(); void actions.archive(row); return }
      if (event?.shiftKey) { event.preventDefault(); void actions.pin(row, !row.pinned); return }
      void openAndRead(row)
    },
    children: [
      // The app's own running arc (same classes as a working core row).
      row.working ? jsx('span', { 'aria-hidden': true, className: 'arc-border arc-row' }) : null,
      jsx('span', {
        className: 'flex w-2 shrink-0 items-center justify-center',
        children: jsx(SessionStatusDot, { storedSessionId: row.id, session: row })
      }),
      jsx(Avatar, { bot: row.bot }),
      jsxs('span', {
        className: 'flex min-w-0 flex-1 flex-col',
        children: [
          jsx('span', {
            className: `truncate text-[0.8125rem] ${row.unreadNow || row.working ? 'font-medium text-foreground' : ''}`,
            children: title
          }),
          jsxs('span', {
            className: `${muted} flex min-w-0 items-center gap-1`,
            children: [
              jsx(SourceIcon, { source: row.source }),
              jsx('span', { className: 'truncate', children: `${platform} · ${row.bot.name}` })
            ]
          })
        ]
      }),
      row.pinned ? jsx('span', {
        className: `${muted} shrink-0`, title: 'Pinned', 'aria-label': 'Pinned',
        children: jsx(Codicon, { name: 'pinned', size: '0.7rem' })
      }) : null,
      jsx('span', { className: `${muted} shrink-0`, children: relativeAge(activity(row)) })
    ]
  })
}

/** Split into the Pinned section (top, newest first) and the recency list. */
function splitPinned(rows, limit) {
  const pinned = rows.filter(row => row.pinned)
  const recent = rows.filter(row => !row.pinned).slice(0, limit)
  return { pinned, recent }
}

const sectionLabel = (text, key) =>
  jsx('div', { className: `${muted} px-1.5 pb-0.5 pt-1.5 uppercase tracking-wide`, children: text }, key)

/** One pop-over panel at a time: sources (filter button), gateways (the header
 *  label) or profiles (the person button). Each lists its own checkboxes and
 *  its own reset, with the source list carrying the brand marks. */
/** The profile's own avatar — the same picture the row shows — with the app
 *  glyph as a fallback when a profile has none. */
function ProfileIcon({ profile }) {
  const q = useQuery({
    queryKey: [ID, 'profile-avatar', profile?.route?.connectionId, profile?.id],
    queryFn: () => (profile?.route ? loadAvatar({ route: profile.route, name: profile.route.targetProfile || profile.id }) : null),
    staleTime: 300_000, retry: false, enabled: Boolean(profile?.route)
  })
  if (q.data && AVATAR_DATA.test(q.data)) {
    return jsx('img', { src: q.data, alt: '', className: 'size-3.5 shrink-0 rounded-full object-cover', decoding: 'async' })
  }
  return jsx(Codicon, { name: 'account', size: '0.7rem' })
}

function FilterPanel({ kind, hidden, seen, onToggle, onReset, gateways = [], hiddenGateways = [],
  onToggleGateway, profiles = [], hiddenProfiles = [], onToggleProfile, onResetProfiles, counts = {} }) {
  const box = (key, label, checked, onChange, attr, icon) => jsxs('label', {
    className: 'flex cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-[0.75rem] hover:bg-(--chrome-action-hover)',
    children: [
      jsx('input', { type: 'checkbox', checked, onChange, [attr]: key }),
      icon || null,
      jsx('span', { className: 'flex-1 truncate', children: label }),
      counts[key] ? jsx('span', { className: muted, children: counts[key] }) : null
    ]
  }, key)
  const head = (label, reset) => jsxs('div', {
    className: 'flex items-center justify-between pb-0.5',
    children: [
      jsx('span', { className: `${muted} uppercase tracking-wide`, children: label }),
      jsx('button', {
        type: 'button', className: `${muted} rounded px-1 hover:text-foreground`, onClick: reset,
        children: 'All'
      })
    ]
  })
  let body
  if (kind === 'gateways') {
    body = [
      head('Gateways', () => gateways.forEach(gw => hiddenGateways.includes(gw.id) && onToggleGateway(gw.id))),
      ...gateways.map(gw => box(gw.id, gw.label, !hiddenGateways.includes(gw.id), () => onToggleGateway(gw.id),
        'data-gateway', jsx(Codicon, { name: gw.id === 'local' ? 'device-desktop' : 'server', size: '0.7rem' })))
    ]
  } else if (kind === 'profiles') {
    body = [
      head('Profiles', onResetProfiles),
      ...profiles.map(p => box(p.id, p.label, !hiddenProfiles.includes(p.id), () => onToggleProfile(p.id),
        'data-profile', jsx(ProfileIcon, { profile: p })))
    ]
  } else {
    const options = [...new Set([...KNOWN_SOURCES, ...seen, ...hidden])]
      .sort((a, b) => sourceLabel(a).localeCompare(sourceLabel(b)))
    body = [
      head('Sources', onReset),
      ...options.map(source => box(source, sourceLabel(source), !hidden.includes(source), () => onToggle(source),
        'data-source', jsx(SourceIcon, { source })))
    ]
  }
  return jsxs('div', {
    className: 'mx-1.5 mb-1 flex flex-col gap-0.5 rounded-md border border-(--ui-stroke-secondary) p-1.5',
    'data-all-sessions-filter': kind,
    style: { maxHeight: '45%', overflowY: 'auto', flexShrink: 0 },
    children: body
  })
}

// One drawer viewport for sessions; the native sections still scroll into view
// below it. Mount this rule only with the expanded list, never the classic pane.
const openList = `.portal-sidebar .portal-sidebar-sections > [data-section-id="${ID}:list"][data-open="true"]`
const drawerStyle = `
  ${openList} { flex: 0 0 100%; }
  ${openList} ~ [data-slot="pinned-section"],
  ${openList} ~ [data-slot="group-chats-section"] { flex-shrink: 0; }
  ${openList} ~ [data-slot="agent-section"] { flex: 0 0 55%; }
`

function SessionList({ children }) {
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [hidden, setHiddenState] = useState(readHidden)
  const [panel, setPanel] = useState(null) // 'sources' | 'gateways' | 'profiles' | null
  const [query, setQuery] = useState('')
  const [searchTerm, setSearchTerm] = useState('')
  useEffect(() => {
    const timer = setTimeout(() => setSearchTerm(query.trim()), SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [query])
  const togglePanel = kind => setPanel(current => (current === kind ? null : kind))
  const [seenSources, setSeenSources] = useState([])
  const [hiddenGateways, setHiddenGatewaysState] = useState(readHiddenGateways)
  const setHiddenGateways = next => { writeHiddenGateways(next); setHiddenGatewaysState(next) }
  const toggleGateway = id =>
    setHiddenGateways(hiddenGateways.includes(id) ? hiddenGateways.filter(g => g !== id) : [...hiddenGateways, id])
  const [hiddenProfiles, setHiddenProfilesState] = useState(readHiddenProfiles)
  const setHiddenProfiles = next => { writeHiddenProfiles(next); setHiddenProfilesState(next) }
  const toggleProfile = id =>
    setHiddenProfiles(hiddenProfiles.includes(id) ? hiddenProfiles.filter(p => p !== id) : [...hiddenProfiles, id])
  const setHidden = next => { writeHidden(next); setHiddenState(next) }
  const toggleSource = source =>
    setHidden(hidden.includes(source) ? hidden.filter(s => s !== source) : [...hidden, source])
  const currentId = useValue(host.state.focusedStoredSessionId)
  // Older builds lack the focused-owner atom. Don't use an ambient gateway
  // as a substitute: a clicked chat can be on any gateway.
  const owner = useValue(host.state.focusedSessionOwner ?? noOwner)
  const busy = useValue(host.state.busy ?? noBusy)
  const snapshotKey = JSON.stringify([limit, hidden])
  const q = useQuery({
    queryKey: [ID, 'session-list', limit, [...hidden].sort().join(',')],
    queryFn: () => loadSessions(limit, hidden),
    // Paint the last list immediately on remount, then refresh in place.
    placeholderData: previous => previous ?? lastResults.get(snapshotKey),
    staleTime: 15_000, retry: false, refetchOnWindowFocus: true,
    refetchInterval: query => (query.state.data?.rows ?? []).some(row => row.working) || busy
      ? REFRESH_BUSY_MS : REFRESH_IDLE_MS
  })
  const rows = q.data?.rows ?? []
  const issues = q.data?.issues ?? []
  const matchingIdCount = currentId ? rows.filter(row => row.id === currentId).length : 0
  const isActive = row => row.id === currentId && (owner
    ? row.route.connectionId === owner.connectionId && [row.route.profile, row.route.targetProfile].includes(owner.profile)
    : matchingIdCount === 1)
  for (const row of rows) {
    // The chat you're in is working when this window says so, even between polls.
    if (busy && isActive(row)) row.working = true
    row.unreadNow = !isActive(row) && isUnread(row)
  }
  useEffect(() => { syncUnread(rows, isActive) }) // eslint-disable-line react-hooks/exhaustive-deps
  // Refetch right away when a turn in this window starts or ends.
  useEffect(() => { void q.refetch() }, [busy]) // eslint-disable-line react-hooks/exhaustive-deps
  // Remember every source we've seen so it stays in the filter after you hide it.
  useEffect(() => {
    const next = [...new Set([...seenSources, ...rows.map(row => sourceKey(row.source))])]
    if (next.length !== seenSources.length) setSeenSources(next)
  }) // eslint-disable-line react-hooks/exhaustive-deps
  // Gateway filter is client-side: the same page serves every choice.
  const profileOf = row => row.route.targetProfile || row.route.profile
  const visibleRows = rows.filter(row => !row.archived && !hiddenGateways.includes(connOf(row.route))
    && !hiddenProfiles.includes(profileOf(row)))
  const { pinned, recent } = splitPinned(visibleRows, limit)
  const gatewayList = q.data?.gateways ?? []
  const profileList = q.data?.profiles ?? [...new Set(rows.map(profileOf))]
    .sort().map(id => ({ id, label: id }))
  const shownProfiles = profileList.filter(p => !hiddenProfiles.includes(p.id))
  const shownGateways = gatewayList.filter(gw => !hiddenGateways.includes(gw.id))
  const counts = {}
  for (const row of rows) {
    counts[sourceKey(row.source)] = (counts[sourceKey(row.source)] || 0) + 1
    const gw = connOf(row.route)
    counts[gw] = (counts[gw] || 0) + 1
    const pr = profileOf(row)
    counts[pr] = (counts[pr] || 0) + 1
  }
  const searching = searchTerm.length > 0
  const search = useQuery({
    queryKey: [ID, 'search', searchTerm, [...hidden].sort().join(','), hiddenGateways.join(','), hiddenProfiles.join(',')],
    queryFn: () => searchAll(searchTerm, hidden),
    enabled: searchTerm.length >= 2,
    staleTime: 60_000, retry: false, placeholderData: previous => previous
  })
  const searchRows = (() => {
    if (!searching) return []
    const shown = (hits) => hits.filter(row => !hiddenGateways.includes(connOf(row.route))
      && !hiddenProfiles.includes(profileOf(row)))
    const server = shown(search.data ?? []).filter(row => !row.archived)
    const serverIds = new Set(server.map(row => row.id))
    const local = visibleRows.filter(row => !serverIds.has(row.id) && matchesQuery(row, searchTerm))
    return [...server, ...local].sort((a, b) => activity(b) - activity(a))
  })()
  const profileLabel = !profileList.length || shownProfiles.length === profileList.length
    ? 'All profiles'
    : shownProfiles.length === 0 ? 'No profile'
      : shownProfiles.length === 1 ? shownProfiles[0].label
        : `${shownProfiles.length} profiles`
  const headerLabel = !gatewayList.length || shownGateways.length === gatewayList.length
    ? 'All gateways'
    : shownGateways.length === 0 ? 'No gateways'
      : shownGateways.length === 1 ? shownGateways[0].label
        : `${shownGateways.length} gateways`
  const [renaming, setRenaming] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const renderRow = row => jsx(RowMenu, {
    row, onRename: setRenaming, onDelete: setDeleting,
    children: jsx(SessionRow, { row, active: isActive(row) })
  }, row.key)
  const unreadCount = visibleRows.filter(row => row.unreadNow).length
  const workingCount = visibleRows.filter(row => row.working).length
  return jsxs('div', {
    className: 'flex h-full min-h-0 flex-col gap-1 px-1.5 py-2', 'data-all-sessions-pane': true,
    children: [
      children,
      jsxs('div', {
        className: 'flex shrink-0 items-center justify-between gap-2 px-1.5 pb-1',
        children: [
          jsx('button', {
            type: 'button', 'data-gateway-filter': true, 'aria-expanded': panel === 'gateways',
            className: `${muted} min-w-0 truncate rounded px-1 uppercase tracking-wide hover:bg-(--chrome-action-hover) hover:text-foreground ${
              hiddenGateways.length ? 'text-foreground' : ''}`,
            title: `${gatewayList.length || 0} gateways — click to choose`,
            onClick: () => togglePanel('gateways'),
            children: headerLabel
          }),
          jsxs('span', {
            className: 'flex items-center gap-1.5',
            children: [
              jsx('span', {
                className: muted, role: 'status',
                children: [workingCount ? `${workingCount} working` : '', unreadCount ? `${unreadCount} new` : '']
                  .filter(Boolean).join(' · ')
              }),
              jsxs('button', {
                type: 'button', 'aria-expanded': panel === 'sources', 'aria-label': 'Filter sources',
                title: hidden.length ? `Hidden sources: ${hidden.map(sourceLabel).join(', ')}` : 'Filter sources',
                className: `${muted} flex items-center gap-0.5 rounded px-1 hover:bg-(--chrome-action-hover) ${hidden.length ? 'text-foreground' : ''}`,
                onClick: () => togglePanel('sources'),
                children: [jsx(Codicon, { name: 'filter', size: '0.8rem' }), hidden.length ? String(hidden.length) : null]
              }),
              jsxs('button', {
                type: 'button', 'aria-expanded': panel === 'profiles', 'aria-label': 'Filter profiles',
                title: hiddenProfiles.length ? `Hidden profiles: ${hiddenProfiles.join(', ')}` : `Profiles: ${profileLabel}`,
                className: `${muted} flex items-center gap-0.5 rounded px-1 hover:bg-(--chrome-action-hover) ${hiddenProfiles.length ? 'text-foreground' : ''}`,
                onClick: () => togglePanel('profiles'),
                children: [jsx(Codicon, { name: 'account', size: '0.8rem' }), hiddenProfiles.length ? String(hiddenProfiles.length) : null]
              })
            ]
          })
        ]
      }),
      jsxs('div', {
        className: 'mx-1.5 flex items-center gap-1 rounded-md border border-(--ui-stroke-secondary) px-1.5 py-0.5',
        'data-all-sessions-search': true,
        children: [
          jsx(Codicon, { name: 'search', size: '0.8rem' }),
          jsx('input', {
            type: 'search', value: query, placeholder: 'Search sessions…', 'aria-label': 'Search sessions',
            className: 'min-w-0 flex-1 bg-transparent py-0.5 text-[0.75rem] text-foreground outline-none placeholder:text-(--ui-text-tertiary)',
            onChange: event => setQuery(event.target.value),
            onKeyDown: event => { if (event.key === 'Escape') { setQuery(''); event.currentTarget.blur() } }
          }),
          query ? jsx('button', {
            type: 'button', 'aria-label': 'Clear search', title: 'Clear search',
            className: `${muted} rounded px-0.5 hover:text-foreground`, onClick: () => setQuery(''),
            children: jsx(Codicon, { name: 'close', size: '0.75rem' })
          }) : null
        ]
      }),
      panel ? jsx(FilterPanel, {
        kind: panel, hidden, seen: seenSources, onToggle: toggleSource, onReset: () => setHidden([...DEFAULT_HIDDEN]),
        gateways: gatewayList, hiddenGateways, onToggleGateway: toggleGateway,
        profiles: profileList, hiddenProfiles, onToggleProfile: toggleProfile,
        onResetProfiles: () => setHiddenProfiles([]), counts
      }) : null,
      issues.length > 0 ? jsx('div', {
        className: `${muted} px-1.5`, role: 'status',
        title: issues.map(issue => [issue.name || issue.label, issue.gateway].filter(Boolean).join(' · ')).join('\n'),
        children: `${issues.length} ${issues.length === 1 ? 'source' : 'sources'} unavailable`
      }) : null,
      searching && !searchRows.length && !search.isFetching ? jsx('div', {
        className: `${muted} px-1.5 py-1`, role: 'status', children: 'No sessions match.'
      }) : null,
      q.isPending || q.error || (!rows.length && !issues.length) ? jsx('div', {
        className: `${muted} px-1.5 py-1`, role: 'status', children: q.isPending ? 'Loading sessions…'
          : q.error ? 'Could not load sessions. Retrying…' : 'No sessions yet.'
      }) : null,
      jsxs('div', {
        className: 'min-h-0 flex-1 overflow-y-auto',
        children: [
          ...(searching
            ? [sectionLabel(search.isFetching ? 'Results · searching…' : `Results (${searchRows.length})`, 'search-label'),
              ...searchRows.map(renderRow)]
            : [...(pinned.length ? [sectionLabel('Pinned', 'pinned-label'), ...pinned.map(renderRow),
              sectionLabel('Recent', 'recent-label')] : []),
            ...recent.map(renderRow)]),
          jsx(RenameDialog, { row: renaming, onClose: () => setRenaming(null) }, 'rename-dialog'),
          jsx(ConfirmDialog, {
            open: Boolean(deleting), onClose: () => setDeleting(null), destructive: true,
            title: 'Delete this session?',
            description: deleting ? `“${deleting.title || 'Untitled session'}” and its messages will be permanently deleted.` : '',
            confirmLabel: 'Delete', busyLabel: 'Deleting…',
            onConfirm: async () => { const row = deleting; setDeleting(null); if (row) await actions.remove(row) }
          }, 'delete-dialog'),
          q.data?.hasOlder ? jsx('button', {
            className: `${muted} w-full rounded py-2 hover:bg-(--chrome-action-hover)`, type: 'button',
            disabled: q.isFetching, onClick: () => setLimit(value => value + PAGE_SIZE),
            children: q.isPlaceholderData ? 'Loading older sessions…' : 'Load older sessions'
          }, 'older') : null
        ]
      })
    ]
  })
}

const noOwner = { get: () => null, listen: () => () => {} }
const noBusy = { get: () => false, listen: () => () => {} }

// Stock Portal has no section slot. Keep its page as a fallback for unpatched
// clients (including the overlay); Classic still uses the original pane.
const PAGE_PATH = `/${ID}`
const ROUTES_AREA = 'routes'
const SIDEBAR_NAV_AREA = 'sidebar.nav'
const isPortal = () => document.documentElement.dataset.shell === 'portal'

function SessionsPage() {
  return jsx('div', {
    className: 'mx-auto flex h-full w-full max-w-3xl min-h-0 flex-col overflow-hidden px-3 py-3',
    children: jsx(SessionList, {})
  })
}

export default {
  id: ID,
  name: 'All Sessions',
  register(ctx) {
    ctx.register({
      id: 'pane', area: 'panes', title: 'All Sessions',
      data: {
        placement: 'left', width: '260px', collapsible: true, hideOnly: true,
        tabTitleText: () => 'All Sessions', dock: { pane: 'sessions', pos: 'center', enforce: true }
      },
      render: () => jsx(SessionList, {})
    })
    const drawer = typeof host.revealSidebarSection === 'function'
    if (drawer) {
      ctx.register({
        id: 'list', area: 'sidebar.section', order: 10,
        data: { label: 'All Sessions', position: 'top' },
        render: () => jsx(SessionList, { children: jsx('style', { children: drawerStyle }) })
      })
    } else {
      ctx.register({
        id: 'page', area: ROUTES_AREA,
        data: { path: PAGE_PATH },
        render: () => jsx(SessionsPage, {})
      })
      ctx.register({
        id: 'nav', area: SIDEBAR_NAV_AREA, order: 40,
        data: { codicon: 'comment-discussion', label: 'All Sessions', path: PAGE_PATH }
      })
    }
    ctx.register({
      id: 'show', area: PALETTE_AREA,
      data: {
        id: ID, label: 'Show All Sessions', keywords: ['gateway', 'discord', 'telegram'],
        run: () => {
          if (!isPortal()) return host.revealPane(PANE)
          if (drawer) return host.revealSidebarSection(`${ID}:list`)
          return host.navigate(PAGE_PATH)
        }
      }
    })
  }
}
