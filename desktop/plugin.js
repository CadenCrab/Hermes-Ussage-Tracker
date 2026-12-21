/**
 * Hermes Usage Tracker — a Hermes Desktop plugin.
 *
 * Tracks your OAuth / subscription plan usage (Claude Pro/Max, ChatGPT/Codex,
 * Nous Portal, OpenRouter, … whatever Hermes core can read) inside the native
 * Hermes Desktop app: the 5-hour / weekly windows, how much is left, when each
 * one resets, a history sparkline, and a heads-up before you hit the wall.
 *
 * Install: copy this file to
 *   ~/.hermes/desktop-plugins/hermes-usage-tracker/plugin.js
 * (the folder name must equal the plugin id). The app hot-loads it.
 *
 * Data sources — all read-only gateway JSON-RPC the app itself uses, so the
 * plugin never touches a credential:
 *   - `model.options`        provider rows with `usage.windows` / `usage.accounts`
 *                            (cache-backed; asking also schedules a background refresh)
 *   - `usage.bars`           the Nous Portal dollar balance (plan + top-up)
 *   - `session.account_usage` the `/usage` account blocks for the focused chat's route
 *   - `host.state.focusedUsage` live token / cost / context stats of the focused chat
 *
 * Plain ESM loaded uncompiled: UI is jsx() calls, not JSX syntax. Only
 * `@hermes/plugin-sdk`, `react` and `react/jsx-runtime` may be imported.
 */

import {
  atom,
  Button,
  COMPOSER_AREAS,
  host,
  icons,
  ListRow,
  PALETTE_AREA,
  PANES_AREA,
  Popover,
  PopoverContent,
  PopoverTrigger,
  ROUTES_AREA,
  SegmentedControl,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  Tip,
  ToggleRow,
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'hermes-usage-tracker'
const ROUTE = '/usage-tracker'

const DEFAULT_PREFS = {
  pollSeconds: 60,
  position: 'bottom', // usage readout: 'bottom' (under the message box) | 'right' (right sidebar pane) | 'off'
  showStatusChip: true,
  alerts: true,
  alertPercent: 20, // notify when a window's REMAINING share drops to this or below
  scope: 'current', // chip/gauge: 'current' provider, or 'tightest' across every provider
  show: 'left' // percentages: 'left' (remaining) or 'used' (like Claude Code's usage page)
}

const HISTORY_MAX_POINTS = 2016 // ~7 days at one point / 5 min
const HISTORY_MIN_GAP_MS = 5 * 60 * 1000
const HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

// ─── pure helpers (exported for tests) ──────────────────────────────────────

function parseMs(value) {
  if (value === null || value === undefined || value === '') return null
  const ms = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function clampPct(n) {
  return Math.max(0, Math.min(100, Math.round(n)))
}

/** A provider row's live windows: rolled-over ones dropped, tightest first. */
function liveWindows(windows, nowMs = Date.now()) {
  return (windows || [])
    .filter(w => w && Number.isFinite(Number(w.used_percent)))
    .map(w => ({
      label: String(w.label || 'Usage'),
      used: clampPct(Number(w.used_percent)),
      remaining: clampPct(100 - Number(w.used_percent)),
      resetMs: parseMs(w.resets_at),
      scope: w.scope === 'model' ? 'model' : 'account'
    }))
    .filter(w => w.resetMs === null || w.resetMs > nowMs)
    .filter(dedupeBy(w => `${w.label}|${w.used}|${w.resetMs === null ? '' : Math.round(w.resetMs / 60000)}`))
    .sort(compareWindows)
}

/** Array.filter predicate that keeps the first item per key. */
function dedupeBy(keyOf) {
  const seen = new Set()
  return item => {
    const k = keyOf(item)
    if (seen.has(k)) return false
    seen.add(k)
    return true
  }
}

/** Fixed display order (short session, weekly, per-model, other) so rows never swap places as numbers move. */
function windowRank(w) {
  const l = w.label.toLowerCase()
  if (w.scope === 'model') return 3
  if (/5\s*h|session|hour/.test(l)) return 0
  if (/week|7\s*d/.test(l)) return 1
  return 2
}

function compareWindows(a, b) {
  return windowRank(a) - windowRank(b) || a.label.localeCompare(b.label)
}

/** Identity of what a window list reports, used to spot the same subscription listed twice. */
function windowsFingerprint(windows) {
  return windows
    .map(w => `${w.label}|${w.used}|${w.resetMs === null ? '' : Math.round(w.resetMs / 60000)}`)
    .sort()
    .join(';')
}

/** Drop accounts that are the same login listed twice (same id, or identical non-empty usage). */
function dedupeAccounts(accounts) {
  const seenIds = new Set()
  const seenPrints = new Set()
  return accounts.filter(a => {
    const print = a.windows.length ? windowsFingerprint(a.windows) : null
    if (seenIds.has(a.id) || (print && seenPrints.has(print))) return false
    seenIds.add(a.id)
    if (print) seenPrints.add(print)
    return true
  })
}

/** Same label set and reset times (within 2 min) — the same subscription read twice, whatever the used % says. */
function sameUsage(a, b) {
  if (!a.length || a.length !== b.length) return false
  return a.every(w => b.some(x => x.label === w.label &&
    (w.resetMs === null || x.resetMs === null ? w.resetMs === x.resetMs : Math.abs(w.resetMs - x.resetMs) <= 120000)))
}

/**
 * Collapse provider rows that report the same usage (e.g. a Claude login surfacing as both
 * "Claude Code (subscription)" and "Anthropic"). Prefers the in-use row, then the first seen;
 * the survivor remembers the other slugs (`aliases`) so their history sparklines carry over.
 */
function mergeProviders(providers) {
  const flatOf = p => (p.accounts ? p.accounts.flatMap(a => a.windows) : p.windows)
  const out = []
  for (const p of providers) {
    const flat = flatOf(p)
    const at = flat.length ? out.findIndex(q => sameUsage(flatOf(q), flat)) : -1
    if (at < 0) { out.push(p); continue }
    const keep = p.isCurrent && !out[at].isCurrent ? p : out[at]
    const drop = keep === p ? out[at] : p
    out[at] = { ...keep, aliases: [...new Set([...(keep.aliases || []), drop.slug, ...(drop.aliases || [])])].filter(x => x !== keep.slug) }
  }
  return out
}

/**
 * Remove short spikes (up to 8 samples, ~40 minutes) that jump away from a steady level and come straight back,
 * before drawing a sparkline. A sustained change (a real reset or climb) is kept.
 */
function despike(series) {
  if (!series || series.length < 3) return series || []
  const out = series.map(pt => pt.slice())
  const MAX_RUN = 8
  let i = 1
  while (i < out.length - 1) {
    let fixed = false
    for (let len = 1; len <= MAX_RUN && i + len < out.length; len++) {
      const a = out[i - 1][1]
      const c = out[i + len][1]
      if (Math.abs(a - c) > 10) continue
      const mid = (a + c) / 2
      let all = true
      for (let k = 0; k < len; k++) if (Math.abs(out[i + k][1] - mid) <= 20) { all = false; break }
      if (!all) continue
      // a climb that ends in a reset is real usage, not a glitch: keep strictly rising runs of 3+
      if (len >= 3 && out.slice(i, i + len).every((pt, k, run) => k === 0 || pt[1] > run[k - 1][1])) continue
      for (let k = 0; k < len; k++) out[i + k][1] = Math.round(a + ((c - a) * (k + 1)) / (len + 1))
      i += len
      fixed = true
      break
    }
    if (!fixed) i++
  }
  return out
}

/** Longest history among a provider's slug and its merged aliases. */
function seriesFor(history, provider, label) {
  let best = null
  for (const slug of [provider.slug, ...(provider.aliases || [])]) {
    const s = history[`${slug}::${label}`]
    if (s && (!best || s.length > best.length)) best = s
  }
  return best
}

/** Normalise one `model.options` provider row into what the UI draws, or null if it reports nothing. */
function normalizeProvider(row, nowMs = Date.now()) {
  if (!row || typeof row !== 'object' || row.authenticated === false) return null
  const usage = row.usage || {}
  const accounts = Array.isArray(usage.accounts) && usage.accounts.length
    ? usage.accounts.map((a, i) => ({
        id: String(a.id || i),
        label: String(a.label || `Account ${i + 1}`),
        state: a.state || 'unknown',
        resetMs: parseMs(a.resets_at),
        windows: liveWindows(a.windows, nowMs)
      }))
    : null
  const uniqueAccounts = accounts ? dedupeAccounts(accounts) : null
  const windows = uniqueAccounts ? [] : liveWindows(usage.windows, nowMs)
  let limit = null
  if (row.limit && row.limit.scope === 'account') {
    const resetMs = parseMs(row.limit.resets_at)
    if (resetMs === null || resetMs > nowMs) limit = { scope: 'account', resetMs }
  } else if (row.limit && row.limit.scope === 'models') {
    const models = Object.entries(row.limit.models || {})
      .map(([model, at]) => ({ model, resetMs: parseMs(at) }))
      .filter(m => m.resetMs !== null && m.resetMs > nowMs)
    if (models.length) limit = { scope: 'models', models }
  }
  if (uniqueAccounts && uniqueAccounts.length === 1 && !limit && uniqueAccounts[0].windows.length) {
    return {
      slug: String(row.slug || ''),
      name: String(row.name || row.slug || 'Provider'),
      isCurrent: Boolean(row.is_current),
      authType: row.auth_type || null,
      windows: uniqueAccounts[0].windows,
      accounts: null,
      limit
    }
  }
  if (!windows.length && !uniqueAccounts && !limit) return null
  return {
    slug: String(row.slug || ''),
    name: String(row.name || row.slug || 'Provider'),
    isCurrent: Boolean(row.is_current),
    authType: row.auth_type || null,
    windows,
    accounts: uniqueAccounts,
    limit
  }
}

/** The single window a compact readout should show: the one you'll hit first. */
function headlineWindow(providers, scope = 'current') {
  const pool = scope === 'current' ? providers.filter(p => p.isCurrent) : providers
  let best = null
  for (const p of pool.length ? pool : providers) {
    const candidates = p.accounts
      ? p.accounts.flatMap(a => a.windows.map(w => ({ ...w, account: a.label })))
      : p.windows
    for (const w of candidates) {
      if (!best || w.remaining < best.window.remaining) best = { provider: p, window: w }
    }
  }
  return best
}

function level(remaining, warnAt = 20) {
  if (remaining <= Math.min(5, warnAt)) return 'critical'
  if (remaining <= warnAt) return 'warn'
  return 'ok'
}

function fmtCountdown(ms, nowMs = Date.now()) {
  if (ms === null || ms === undefined) return null
  let s = Math.max(0, Math.round((ms - nowMs) / 1000))
  if (s < 60) return 'now'
  const d = Math.floor(s / 86400); s -= d * 86400
  const h = Math.floor(s / 3600); s -= h * 3600
  const m = Math.floor(s / 60)
  if (d) return `${d}d ${h}h`
  if (h) return `${h}h ${m}m`
  return `${m}m`
}

function fmtClock(ms, nowMs = Date.now()) {
  if (ms === null || ms === undefined) return null
  const sameDay = new Date(ms).toDateString() === new Date(nowMs).toDateString()
  return new Intl.DateTimeFormat(undefined, sameDay
    ? { hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', hour: 'numeric', minute: '2-digit' }).format(ms)
}

function fmtTokens(n) {
  const v = Number(n) || 0
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(v >= 1e5 ? 0 : 1)}k`
  return String(v)
}

function fmtUsd(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return null
  return v < 1 && v > 0 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`
}

/** Append one sample per window to the history, thinned and aged out. Pure. */
function appendHistory(history, providers, nowMs = Date.now()) {
  const next = { ...(history || {}) }
  for (const p of providers) {
    const windows = p.accounts
      ? p.accounts.flatMap(a => a.windows.map(w => ({ ...w, label: `${a.label} · ${w.label}` })))
      : p.windows
    for (const w of windows) {
      const key = `${p.slug}::${w.label}`
      const series = (next[key] || []).filter(pt => nowMs - pt[0] <= HISTORY_MAX_AGE_MS)
      const last = series[series.length - 1]
      if (last && nowMs - last[0] < HISTORY_MIN_GAP_MS) {
        series[series.length - 1] = [last[0], w.used]
      } else {
        series.push([nowMs, w.used])
      }
      next[key] = series.slice(-HISTORY_MAX_POINTS)
    }
  }
  for (const key of Object.keys(next)) {
    if (!next[key].length || nowMs - next[key][next[key].length - 1][0] > HISTORY_MAX_AGE_MS) delete next[key]
  }
  return next
}

/** Which windows just crossed the alert line (once per window per reset period). Pure. */
function crossings(providers, alreadyNotified, alertPercent) {
  const out = []
  for (const p of providers) {
    const windows = p.accounts
      ? p.accounts.flatMap(a => a.windows.map(w => ({ ...w, label: `${a.label} · ${w.label}` })))
      : p.windows
    for (const w of windows) {
      const lvl = level(w.remaining, alertPercent)
      if (lvl === 'ok') continue
      const key = `${p.slug}::${w.label}::${w.resetMs ?? 'none'}::${lvl}`
      if (!alreadyNotified[key]) out.push({ key, provider: p, window: w, level: lvl })
    }
  }
  return out
}

// ─── store ──────────────────────────────────────────────────────────────────

const POSITIONS = ['bottom', 'right', 'off']
const SHOW_MODES = ['left', 'used']

/** The number a readout shows for a window: what's left, or what's used. Bars always fill with used. */
function shownPct(w, show = 'left') {
  return show === 'used' ? w.used : w.remaining
}

/** "63% left" or "37% used". */
function pctText(w, show = 'left') {
  return `${shownPct(w, show)}% ${show === 'used' ? 'used' : 'left'}`
}

/** Stored prefs → current shape. v1 had an on/off `showComposerGauge`; it maps onto `position`. */
function migratePrefs(stored) {
  const { showComposerGauge, ...rest } = stored && typeof stored === 'object' ? stored : {}
  const prefs = { ...DEFAULT_PREFS, ...rest }
  if (!('position' in rest) && showComposerGauge === false) prefs.position = 'off'
  if (!POSITIONS.includes(prefs.position)) prefs.position = DEFAULT_PREFS.position
  if (!SHOW_MODES.includes(prefs.show)) prefs.show = DEFAULT_PREFS.show
  return prefs
}

function createStore(ctx) {
  const prefs = atom(migratePrefs(ctx.storage.get('prefs', {})))
  const data = atom({ providers: [], nous: null, fetchedAt: null, error: null, loading: false })
  const history = atom(ctx.storage.get('history', {}))
  const tick = atom(Date.now()) // drives countdowns
  let notified = ctx.storage.get('notified', {})
  let inflight = null

  const setPrefs = patch => {
    prefs.set({ ...prefs.get(), ...patch })
    ctx.storage.set('prefs', prefs.get())
  }

  const maybeAlert = providers => {
    const p = prefs.get()
    if (!p.alerts) return
    const fresh = crossings(providers, notified, p.alertPercent)
    if (!fresh.length) return
    for (const c of fresh) {
      notified[c.key] = Date.now()
      const reset = c.window.resetMs ? ` Resets ${fmtClock(c.window.resetMs)} (in ${fmtCountdown(c.window.resetMs)}).` : ''
      const title = c.level === 'critical' ? `${c.provider.name}: almost out` : `${c.provider.name}: running low`
      const body = `${c.window.label}: ${pctText(c.window, p.show)}.${reset}`
      Promise.resolve(ctx.os?.notify?.({ title, body, onActivate: () => host.navigate(ROUTE) })).catch(() => {})
      host.notify({ kind: c.level === 'critical' ? 'error' : 'warning', title, message: body })
    }
    // forget keys older than 8 days
    const cutoff = Date.now() - 8 * 24 * 60 * 60 * 1000
    notified = Object.fromEntries(Object.entries(notified).filter(([, t]) => t > cutoff))
    ctx.storage.set('notified', notified)
  }

  const STALE_MS = 15 * 60 * 1000
  const lastSeen = new Map() // slug -> { provider, at }

  /** Providers the cache briefly stopped reporting stay on screen (marked stale) instead of blinking out. */
  const withStale = (providers, now, authedSlugs) => {
    for (const p of providers) lastSeen.set(p.slug, { provider: p, at: now })
    const kept = []
    for (const [slug, { provider, at }] of lastSeen) {
      if (providers.some(p => p.slug === slug)) continue
      if (!authedSlugs.has(slug) || now - at > STALE_MS) { lastSeen.delete(slug); continue }
      const windows = provider.windows.filter(w => w.resetMs === null || w.resetMs > now)
      const accounts = provider.accounts
        ? provider.accounts.map(a => ({ ...a, windows: a.windows.filter(w => w.resetMs === null || w.resetMs > now) }))
        : null
      if (!windows.length && !(accounts && accounts.some(a => a.windows.length))) { lastSeen.delete(slug); continue }
      kept.push({ ...provider, windows, accounts, isCurrent: false, stale: true })
    }
    return [...providers, ...kept]
  }

  const refresh = ({ silent = false } = {}) => {
    if (inflight) return inflight
    if (!silent) data.set({ ...data.get(), loading: true })
    inflight = (async () => {
      try {
        // Ask about the focused chat's route: without a session_id, `is_current`
        // reflects the config default model, not the model this chat is using.
        const sid = host.state.focusedSessionId?.get?.() || null
        const [options, bars] = await Promise.all([
          (sid ? host.request('model.options', { session_id: sid }).catch(() => host.request('model.options', {})) : host.request('model.options', {})),
          host.request('usage.bars', {}).catch(() => null)
        ])
        const now = Date.now()
        const rows = options?.providers || []
        const authedSlugs = new Set(rows.filter(r => r && r.authenticated !== false).map(r => String(r.slug || '')))
        const fresh = mergeProviders(rows.map(r => normalizeProvider(r, now)).filter(Boolean))
        const providers = mergeProviders(withStale(fresh, now, authedSlugs))
        providers.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.name.localeCompare(b.name))
        const nous = bars && bars.available ? bars : null
        data.set({ providers, nous, fetchedAt: now, error: null, loading: false })
        // alerts and history only trust live reads, never carried-over stale rows
        const live = providers.filter(p => !p.stale)
        const h = appendHistory(history.get(), live, now)
        history.set(h)
        ctx.storage.set('history', h)
        maybeAlert(live)
      } catch (error) {
        // keep showing the last good numbers; just flag the failed refresh
        data.set({ ...data.get(), error: String(error?.message || error), loading: false })
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  // `model.options` answers from cache and warms it in the background, so a
  // forced refresh asks once more a few seconds later to pick up the new read.
  const refreshNow = () => refresh().then(() => new Promise(r => ctx.setTimeout(r, 6000))).then(() => refresh({ silent: true }))

  const clearHistory = () => {
    history.set({})
    ctx.storage.set('history', {})
  }

  return { prefs, data, history, tick, setPrefs, refresh, refreshNow, clearHistory }
}

// ─── styles ─────────────────────────────────────────────────────────────────
// Plugin classes are not in the app's Tailwind build, so the plugin ships its
// own small stylesheet — colours only ever come from theme variables.

const CSS = `
.hut-chip{display:inline-flex;align-items:center;gap:6px;height:100%;padding:0 6px;font-size:.6875rem;color:var(--ui-text-tertiary);background:none;border:0;cursor:pointer;border-radius:4px;font-variant-numeric:tabular-nums}
.hut-chip:hover{background:var(--chrome-action-hover);color:var(--ui-text-primary)}
.hut-mini{position:relative;width:34px;height:5px;border-radius:3px;background:color-mix(in srgb,var(--ui-stroke-secondary) 45%,transparent);overflow:hidden;flex:none}
.hut-mini>i{position:absolute;inset:0 auto 0 0;border-radius:3px;background:var(--hut-c)}
.hut-ok{--hut-c:var(--ui-green,var(--ui-accent))}
.hut-warn{--hut-c:var(--ui-yellow,var(--ui-orange,var(--ui-accent)))}
.hut-critical{--hut-c:var(--ui-red,var(--dt-destructive,var(--ui-accent)))}
.hut-under{display:flex;align-items:center;gap:8px;margin:4px auto 0;padding:2px 10px;font-size:.6875rem;color:var(--ui-text-tertiary);background:none;border:0;cursor:pointer;border-radius:999px;font-variant-numeric:tabular-nums}
.hut-under:hover{color:var(--ui-text-secondary);background:var(--chrome-action-hover)}
.hut-under b{font-weight:500;color:var(--ui-text-secondary)}
.hut-page{height:100%;overflow:auto}
.hut-wrap{max-width:880px;margin:0 auto;padding:24px 24px 48px;display:flex;flex-direction:column;gap:16px;color:var(--ui-text-primary);font-size:13px}
.hut-head{display:flex;align-items:center;gap:12px}
.hut-head h1{font-size:18px;font-weight:600;margin:0;flex:1}
.hut-sub{color:var(--ui-text-tertiary);font-size:12px}
.hut-card{border:1px solid color-mix(in srgb,var(--ui-stroke-secondary) 55%,transparent);border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:12px}
.hut-card h2{font-size:14px;font-weight:600;margin:0;display:flex;align-items:center;gap:8px}
.hut-pill{font-size:10.5px;font-weight:500;padding:1px 7px;border-radius:999px;color:var(--ui-accent);background:color-mix(in srgb,var(--ui-accent) 14%,transparent)}
.hut-pill.hut-bad{color:var(--ui-red,var(--dt-destructive));background:color-mix(in srgb,var(--ui-red,var(--dt-destructive)) 14%,transparent)}
.hut-row{display:grid;grid-template-columns:minmax(120px,190px) 1fr auto;gap:12px;align-items:center}
.hut-row .hut-l{color:var(--ui-text-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hut-bar{position:relative;height:8px;border-radius:4px;background:color-mix(in srgb,var(--ui-stroke-secondary) 40%,transparent);overflow:hidden}
.hut-bar>i{position:absolute;inset:0 auto 0 0;border-radius:4px;background:var(--hut-c);transition:width .4s ease}
.hut-r{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.hut-r small{display:block;color:var(--ui-text-tertiary);font-size:11px}
.hut-spark{width:100%;height:40px;display:block}
.hut-spark path{fill:none;stroke:var(--ui-accent);stroke-width:1.5}
.hut-spark .hut-area{fill:color-mix(in srgb,var(--ui-accent) 12%,transparent);stroke:none}
.hut-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.hut-stat{display:flex;flex-direction:column;gap:2px}
.hut-stat span{color:var(--ui-text-tertiary);font-size:11px}
.hut-stat b{font-size:16px;font-weight:600;font-variant-numeric:tabular-nums}
.hut-lines{margin:0;white-space:pre-wrap;font-family:var(--font-mono,ui-monospace,monospace);font-size:11.5px;color:var(--ui-text-secondary)}
.hut-empty{color:var(--ui-text-tertiary);line-height:1.5}
.hut-pop{width:320px;display:flex;flex-direction:column;gap:10px;font-size:12px;color:var(--ui-text-primary)}
.hut-pop .hut-row{grid-template-columns:96px 1fr auto;gap:8px}
.hut-pop h3{margin:0;font-size:12px;font-weight:600}
.hut-side{height:100%;overflow:auto;padding:12px}
.hut-side .hut-pop{width:auto}
.hut-side-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.hut-acct{display:flex;flex-direction:column;gap:6px;padding-left:10px;border-left:2px solid color-mix(in srgb,var(--ui-stroke-secondary) 50%,transparent)}
`

// ─── components ─────────────────────────────────────────────────────────────

function useNow(store) {
  return useValue(store.tick)
}

function Bar({ pct, lvl, mini }) {
  return jsx('span', {
    className: `${mini ? 'hut-mini' : 'hut-bar'} hut-${lvl}`,
    role: 'meter',
    'aria-valuemin': 0,
    'aria-valuemax': 100,
    'aria-valuenow': pct,
    children: jsx('i', { style: { width: `${pct}%` } })
  })
}

function WindowRow({ w, warnAt, now, show }) {
  const lvl = level(w.remaining, warnAt)
  const reset = w.resetMs ? `resets ${fmtClock(w.resetMs, now)} · ${fmtCountdown(w.resetMs, now)}` : 'no reset reported'
  return jsxs('div', {
    className: 'hut-row',
    children: [
      jsx('span', { className: 'hut-l', title: w.scope === 'model' ? 'Caps one model family only' : 'Account-wide', children: w.label }),
      jsx(Bar, { pct: w.used, lvl }),
      jsxs('span', { className: 'hut-r', children: [pctText(w, show), jsx('small', { children: reset })] })
    ]
  })
}

function Sparkline({ series }) {
  if (!series || series.length < 2) return null
  const W = 600
  const H = 40
  const t0 = series[0][0]
  const t1 = series[series.length - 1][0]
  const span = Math.max(1, t1 - t0)
  const pts = series.map(([t, v]) => [((t - t0) / span) * W, H - (Math.max(0, Math.min(100, v)) / 100) * (H - 2) - 1])
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('')
  return jsxs('svg', {
    className: 'hut-spark',
    viewBox: `0 0 ${W} ${H}`,
    preserveAspectRatio: 'none',
    'aria-label': '% used over time',
    children: [
      jsx('path', { className: 'hut-area', d: `${line}L${W},${H}L0,${H}Z` }),
      jsx('path', { d: line, vectorEffect: 'non-scaling-stroke' })
    ]
  })
}

function ProviderCard({ store, provider, compact }) {
  const { alertPercent, show } = useValue(store.prefs)
  const history = useValue(store.history)
  const now = useNow(store)
  const p = provider
  const limited = p.limit?.scope === 'account'
  const header = jsxs(compact ? 'h3' : 'h2', {
    children: [
      p.name,
      p.isCurrent ? jsx('span', { className: 'hut-pill', children: 'in use' }) : null,
      p.stale ? jsx('span', { className: 'hut-pill', title: 'Hermes has not refreshed this provider recently; showing the last known numbers', children: 'last known' }) : null,
      limited ? jsx('span', { className: 'hut-pill hut-bad', children: p.limit.resetMs ? `limited · back ${fmtClock(p.limit.resetMs, now)}` : 'limited' }) : null
    ]
  })
  const body = []
  if (p.accounts) {
    for (const a of p.accounts) {
      body.push(jsxs('div', {
        className: 'hut-acct',
        children: [
          jsxs('div', { className: 'hut-sub', children: [a.label, ' · ', a.state, a.state === 'limited' && a.resetMs ? ` until ${fmtClock(a.resetMs, now)}` : ''] }),
          ...(a.windows.length
            ? a.windows.map(w => jsx(WindowRow, { w, warnAt: alertPercent, now, show }, w.label))
            : [jsx('div', { className: 'hut-empty', children: 'No live usage reported for this account yet.' }, 'none')])
        ]
      }, a.id))
    }
  } else {
    for (const w of p.windows) {
      body.push(jsx(WindowRow, { w, warnAt: alertPercent, now, show }, w.label))
      if (!compact) {
        const series = despike(seriesFor(history, p, w.label))
        if (series.length > 1) body.push(jsx(Sparkline, { series }, `${w.label}-spark`))
      }
    }
  }
  if (p.limit?.scope === 'models') {
    body.push(jsx('div', {
      className: 'hut-sub',
      children: 'Cooling down: ' + p.limit.models.map(m => `${m.model} (back ${fmtClock(m.resetMs, now)})`).join(', ')
    }, 'models'))
  }
  return compact
    ? jsxs('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 }, children: [header, ...body] })
    : jsxs('section', { className: 'hut-card', children: [header, ...body] })
}

/** The Portal reports `available` even with nothing to show; skip the card then. */
function hasNousData(nous) {
  if (!nous) return false
  const plan = nous.plan_bar
  if (plan && plan.total_usd > 0) return true
  return ['total_spendable_usd', 'subscription_remaining_usd', 'topup_remaining_usd'].some(k => Number.isFinite(Number(nous[k])) && nous[k] !== null) || Boolean(nous.renews_display || nous.renews_at)
}

function NousCard({ nous }) {
  const stat = (label, value) => value ? jsxs('div', { className: 'hut-stat', children: [jsx('span', { children: label }), jsx('b', { children: value })] }) : null
  const plan = nous.plan_bar
  const planPct = plan && plan.total_usd > 0 ? clampPct((plan.spent_usd / plan.total_usd) * 100) : null
  return jsxs('section', {
    className: 'hut-card',
    children: [
      jsxs('h2', { children: ['Nous Portal', nous.plan_name ? jsx('span', { className: 'hut-pill', children: nous.plan_name }) : null] }),
      planPct !== null ? jsxs('div', {
        className: 'hut-row',
        children: [
          jsx('span', { className: 'hut-l', children: 'Plan credit' }),
          jsx(Bar, { pct: planPct, lvl: level(100 - planPct) }),
          jsxs('span', { className: 'hut-r', children: [`${fmtUsd(plan.remaining_usd)} left`, jsx('small', { children: `of ${fmtUsd(plan.total_usd)}` })] })
        ]
      }) : null,
      jsxs('div', {
        className: 'hut-grid',
        children: [
          stat('Spendable', fmtUsd(nous.total_spendable_usd)),
          stat('Subscription', fmtUsd(nous.subscription_remaining_usd)),
          stat('Top-up', fmtUsd(nous.topup_remaining_usd)),
          stat('Renews', nous.renews_display || (nous.renews_at ? fmtClock(parseMs(nous.renews_at)) : null))
        ]
      })
    ]
  })
}

function SessionCard({ store }) {
  const { show } = useValue(store.prefs)
  const usage = useValue(host.state.focusedUsage)
  const model = useValue(host.state.model)
  if (!usage) return null
  const stat = (label, value) => jsxs('div', { className: 'hut-stat', children: [jsx('span', { children: label }), jsx('b', { children: value })] })
  const ctxPct = Number.isFinite(usage.context_percent) ? `${Math.round(usage.context_percent)}%` : '—'
  return jsxs('section', {
    className: 'hut-card',
    children: [
      jsxs('h2', { children: ['This chat', model ? jsx('span', { className: 'hut-pill', children: model }) : null] }),
      jsxs('div', {
        className: 'hut-grid',
        children: [
          stat('Total tokens', fmtTokens(usage.total)),
          stat('Input', fmtTokens(usage.input)),
          stat('Output', fmtTokens(usage.output)),
          stat('API calls', String(usage.calls ?? 0)),
          stat('Context', ctxPct),
          usage.cost_usd ? stat('Est. cost', fmtUsd(usage.cost_usd)) : null,
          Number.isFinite(usage.cache_hit_pct) ? stat('Cache hits', `${Math.round(usage.cache_hit_pct)}%`) : null,
          usage.plan_gauge ? stat(usage.plan_gauge.label || 'Plan', (u => pctText({ used: u, remaining: 100 - u }, show))(clampPct(usage.plan_gauge.used_bp / 100))) : null
        ]
      })
    ]
  })
}

function AccountLines() {
  const sessionId = useValue(host.state.focusedSessionId)
  const [state, setState] = useState({ loading: false, lines: null, error: null })
  useEffect(() => {
    if (!sessionId) { setState({ loading: false, lines: null, error: null }); return }
    let live = true
    setState(s => ({ ...s, loading: true }))
    host.request('session.account_usage', { session_id: sessionId })
      .then(r => { if (live) setState({ loading: false, error: null, lines: [...(r?.lines || []), ...(r?.nous_lines || [])] }) })
      .catch(e => { if (live) setState({ loading: false, lines: null, error: String(e?.message || e) }) })
    return () => { live = false }
  }, [sessionId])
  if (!sessionId) return null
  return jsxs('section', {
    className: 'hut-card',
    children: [
      jsx('h2', { children: '/usage for this chat’s route' }),
      state.loading ? jsx('div', { className: 'hut-sub', children: 'Asking the provider…' })
        : state.error ? jsx('div', { className: 'hut-sub', children: state.error })
          : state.lines && state.lines.length ? jsx('pre', { className: 'hut-lines', children: state.lines.join('\n') })
            : jsx('div', { className: 'hut-sub', children: 'This route reports no account limits.' })
    ]
  })
}

function UsagePage({ store }) {
  const data = useValue(store.data)
  const now = useNow(store)
  useEffect(() => { void store.refresh({ silent: !!store.data.get().fetchedAt }) }, [])
  const ago = data.fetchedAt ? fmtCountdown(now + (now - data.fetchedAt), now) : null
  const updated = ago === null ? 'Loading…' : ago === 'now' ? 'Updated just now' : `Updated ${ago} ago`
  return jsx('div', {
    className: 'hut-page',
    children: jsxs('div', {
      className: 'hut-wrap',
      children: [
        jsxs('div', {
          className: 'hut-head',
          children: [
            jsx('h1', { children: 'Usage' }),
            jsx('span', { className: 'hut-sub', children: data.error ? `Couldn’t refresh: ${data.error}` : updated }),
            jsx(Button, { variant: 'outline', size: 'xs', disabled: data.loading, onClick: () => void store.refreshNow(), children: data.loading ? 'Refreshing…' : 'Refresh' })
          ]
        }),
        ...data.providers.map(p => jsx(ProviderCard, { store, provider: p }, p.slug)),
        data.nous && hasNousData(data.nous) ? jsx(NousCard, { nous: data.nous }) : null,
        !data.providers.length && !data.nous && data.fetchedAt
          ? jsx('section', {
              className: 'hut-card',
              children: jsx('div', {
                className: 'hut-empty',
                children: 'No plan usage to show yet. Sign in to a subscription provider (Claude, ChatGPT/Codex, Nous Portal, OpenRouter …) with `hermes model`, then send a message. Hermes reads plan usage in the background, so the first numbers can take a minute to appear.'
              })
            })
          : null,
        jsx(SessionCard, { store }),
        jsx(AccountLines, {})
      ]
    })
  })
}

function ChipLabel({ store, hit }) {
  const { alertPercent, show } = useValue(store.prefs)
  const now = useNow(store)
  if (!hit) return jsxs('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 }, children: [icons.Activity ? jsx(icons.Activity, { size: 12 }) : null, 'usage'] })
  const lvl = level(hit.window.remaining, alertPercent)
  return jsxs('span', {
    style: { display: 'inline-flex', alignItems: 'center', gap: 6 },
    children: [
      jsx(Bar, { pct: hit.window.used, lvl, mini: true }),
      `${shownPct(hit.window, show)}%`,
      hit.window.resetMs ? jsx('span', { style: { opacity: 0.7 }, children: fmtCountdown(hit.window.resetMs, now) }) : null
    ]
  })
}

function StatusChip({ store }) {
  const prefs = useValue(store.prefs)
  const data = useValue(store.data)
  const [open, setOpen] = useState(false)
  if (!prefs.showStatusChip) return null
  const hit = headlineWindow(data.providers, prefs.scope)
  const tip = hit ? `${hit.provider.name} · ${hit.window.label}: ${pctText(hit.window, prefs.show)}` : 'Plan usage'
  return jsxs(Popover, {
    open,
    onOpenChange: setOpen,
    children: [
      jsx(PopoverTrigger, {
        asChild: true,
        children: jsx('button', { type: 'button', className: 'hut-chip', 'aria-label': tip, title: tip, children: jsx(ChipLabel, { store, hit }) })
      }),
      jsx(PopoverContent, {
        side: 'top',
        align: 'end',
        children: jsxs('div', {
          className: 'hut-pop',
          children: [
            ...(data.providers.length
              ? data.providers.map(p => jsx(ProviderCard, { store, provider: p, compact: true }, p.slug))
              : [jsx('div', { className: 'hut-empty', children: 'No plan usage reported yet.' }, 'none')]),
            jsxs('div', {
              style: { display: 'flex', gap: 6, justifyContent: 'flex-end' },
              children: [
                jsx(Button, { variant: 'ghost', size: 'xs', onClick: () => void store.refreshNow(), children: 'Refresh' }),
                jsx(Button, { variant: 'outline', size: 'xs', onClick: () => { setOpen(false); host.navigate(ROUTE) }, children: 'Open tracker' })
              ]
            })
          ]
        })
      })
    ]
  })
}

function ComposerGauge({ store }) {
  const prefs = useValue(store.prefs)
  const data = useValue(store.data)
  const now = useNow(store)
  if (prefs.position !== 'bottom') return null
  const hit = headlineWindow(data.providers, prefs.scope)
  if (!hit) return null
  const lvl = level(hit.window.remaining, prefs.alertPercent)
  const reset = hit.window.resetMs ? ` · resets in ${fmtCountdown(hit.window.resetMs, now)}` : ''
  return jsx(Tip, {
    label: 'Open the usage tracker',
    children: jsxs('button', {
      type: 'button',
      className: 'hut-under',
      onClick: () => host.navigate(ROUTE),
      children: [
        jsx(Bar, { pct: hit.window.used, lvl, mini: true }),
        jsxs('span', { children: [jsx('b', { children: hit.provider.name }), ` · ${hit.window.label} · ${pctText(hit.window, prefs.show)}${reset}`] })
      ]
    })
  })
}

function SidebarPane({ store }) {
  const data = useValue(store.data)
  const prefs = useValue(store.prefs)
  const hit = headlineWindow(data.providers, prefs.scope)
  return jsx('div', {
    className: 'hut-side',
    children: jsxs('div', {
      className: 'hut-pop',
      children: [
        jsxs('div', {
          className: 'hut-side-head',
          children: [
            jsx('span', { className: 'hut-sub', children: hit ? `${hit.provider.name} · ${hit.window.label}: ${pctText(hit.window, prefs.show)}` : 'Plan usage' }),
            jsx(Button, { variant: 'ghost', size: 'xs', disabled: data.loading, onClick: () => void store.refreshNow(), children: data.loading ? '…' : 'Refresh' })
          ]
        }),
        ...(data.providers.length
          ? data.providers.map(p => jsx(ProviderCard, { store, provider: p, compact: true }, p.slug))
          : [jsx('div', { className: 'hut-empty', children: data.fetchedAt ? 'No plan usage reported yet.' : 'Loading…' }, 'none')]),
        data.nous && data.nous.total_spendable_usd !== undefined && data.nous.total_spendable_usd !== null
          ? jsxs('div', { className: 'hut-sub', children: ['Nous Portal: ', jsx('b', { children: fmtUsd(data.nous.total_spendable_usd) }), ' spendable'] })
          : null,
        jsx(Button, { variant: 'outline', size: 'xs', onClick: () => host.navigate(ROUTE), children: 'Open full tracker' })
      ]
    })
  })
}

function SettingsPage({ store }) {
  const prefs = useValue(store.prefs)
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 4 },
    children: [
      jsx(ListRow, {
        title: 'Usage readout position',
        description: 'Bottom: one line under the message box. Right sidebar: a Usage panel in the right-hand column (drag its tab anywhere; closing it turns the plugin off — switch back here or in Capabilities → Plugins). Works in both the redesigned and classic interface.',
        action: jsx(SegmentedControl, {
          value: prefs.position,
          onChange: v => store.setPrefs({ position: v }),
          options: [{ id: 'bottom', label: 'Bottom' }, { id: 'right', label: 'Right sidebar' }, { id: 'off', label: 'Off' }]
        })
      }),
      jsx(ToggleRow, {
        label: 'Status-bar chip',
        description: 'Classic interface: the bottom status bar. Redesign: the rail’s System popover (Advanced mode).',
        checked: prefs.showStatusChip,
        onChange: on => store.setPrefs({ showStatusChip: on })
      }),
      jsx(ListRow, {
        title: 'Which window to show',
        description: 'Follow the provider you’re chatting with, or always show the tightest window across every signed-in provider.',
        action: jsx(SegmentedControl, {
          value: prefs.scope,
          onChange: v => store.setPrefs({ scope: v }),
          options: [{ id: 'current', label: 'Current provider' }, { id: 'tightest', label: 'Tightest overall' }]
        })
      }),
      jsx(ListRow, {
        title: 'Show percentages as',
        description: 'Left counts down to zero (63% left). Used counts up to 100% (37% used), like Claude Code’s usage page. Alerts still trigger on what’s left.',
        action: jsx(SegmentedControl, {
          value: prefs.show,
          onChange: v => store.setPrefs({ show: v }),
          options: [{ id: 'left', label: '% left' }, { id: 'used', label: '% used' }]
        })
      }),
      jsx(ToggleRow, {
        label: 'Low-usage alerts',
        description: 'A desktop notification when a window drops to the threshold below, and again near empty. Once per window per reset.',
        checked: prefs.alerts,
        onChange: on => store.setPrefs({ alerts: on })
      }),
      jsx(ListRow, {
        title: 'Alert when remaining is at or below',
        action: jsx(SegmentedControl, {
          value: String(prefs.alertPercent),
          onChange: v => store.setPrefs({ alertPercent: Number(v) }),
          options: ['10', '20', '30', '50'].map(v => ({ id: v, label: `${v}%` }))
        })
      }),
      jsx(ListRow, {
        title: 'Refresh every',
        description: 'Hermes reads provider usage APIs in the background and caches them; this is how often the tracker asks for the latest.',
        action: jsx(SegmentedControl, {
          value: String(prefs.pollSeconds),
          onChange: v => store.setPrefs({ pollSeconds: Number(v) }),
          options: [['30', '30s'], ['60', '1m'], ['300', '5m'], ['900', '15m']].map(([id, label]) => ({ id, label }))
        })
      }),
      jsx(ListRow, {
        title: 'History',
        description: 'Seven days of samples are kept on this computer for the sparklines.',
        action: jsx(Button, { variant: 'outline', size: 'xs', onClick: store.clearHistory, children: 'Clear history' })
      })
    ]
  })
}

// ─── plugin ─────────────────────────────────────────────────────────────────

export const __test__ = {
  parseMs, migratePrefs, liveWindows, mergeProviders, despike, hasNousData, dedupeAccounts, normalizeProvider, headlineWindow, level, fmtCountdown, appendHistory, crossings, shownPct, pctText, DEFAULT_PREFS
}

export default {
  id: ID,
  name: 'Usage Tracker',
  description: 'OAuth / subscription plan usage — 5-hour and weekly windows, resets, history and low-usage alerts.',
  register(ctx) {
    const style = document.createElement('style')
    style.dataset.plugin = ID
    style.textContent = CSS
    document.head.append(style)
    ctx.onDispose(() => style.remove())

    const store = createStore(ctx)

    // Polling: a self-rescheduling timer so a changed interval applies at once.
    let cancelPoll = () => {}
    const schedule = () => {
      cancelPoll()
      cancelPoll = ctx.setTimeout(() => { void store.refresh({ silent: true }).finally(schedule) }, Math.max(15, store.prefs.get().pollSeconds) * 1000)
    }
    void store.refresh().finally(schedule)
    let lastPoll = store.prefs.get().pollSeconds
    // The right-sidebar pane exists only while that position is chosen.
    let disposePane = null
    const syncPane = position => {
      if (position === 'right' && !disposePane) {
        disposePane = ctx.register({
          id: 'pane',
          area: PANES_AREA,
          title: 'Usage',
          data: { placement: 'right', width: '300px' },
          render: () => jsx(SidebarPane, { store })
        })
      } else if (position !== 'right' && disposePane) {
        disposePane()
        disposePane = null
      }
    }
    const unsubPrefs = store.prefs.subscribe?.(p => {
      if (p.pollSeconds !== lastPoll) { lastPoll = p.pollSeconds; schedule() }
      syncPane(p.position)
    })
    if (typeof unsubPrefs !== 'function') syncPane(store.prefs.get().position)
    if (typeof unsubPrefs === 'function') ctx.onDispose(unsubPrefs)

    // Countdown clock (30s is plenty for minute-resolution labels).
    ctx.setInterval(() => store.tick.set(Date.now()), 30000)

    // A finished turn spends quota: re-read shortly after (debounced).
    let cancelBurst = () => {}
    const afterTurn = () => {
      cancelBurst()
      cancelBurst = ctx.setTimeout(() => void store.refreshNow(), 4000)
    }
    ctx.onEvent('message.complete', afterTurn)
    // Gateway reconnects / profile switches change what's signed in.
    ctx.onEvent('gateway.ready', () => void store.refresh({ silent: true }))
    // Switching chats can switch provider: re-read so "in use" follows the focused chat.
    let lastSid = host.state.focusedSessionId?.get?.() || null
    const unsubSid = host.state.focusedSessionId?.listen?.(sid => {
      if ((sid || null) === lastSid) return
      lastSid = sid || null
      void store.refresh({ silent: true })
    })
    if (typeof unsubSid === 'function') ctx.onDispose(unsubSid)

    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => jsx(UsagePage, { store }) },
      { id: 'nav', area: SIDEBAR_NAV_AREA, data: { path: ROUTE, label: 'Usage', codicon: 'pulse' } },
      { id: 'chip', area: STATUSBAR_AREAS.right, order: 120, render: () => jsx(StatusChip, { store }) },
      { id: 'gauge', area: COMPOSER_AREAS.underside, order: 50, render: () => jsx(ComposerGauge, { store }) },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: { id: `${ID}.open`, label: 'Usage: Open tracker', keywords: ['usage', 'quota', 'limit', 'oauth', 'plan', 'tokens'], run: () => host.navigate(ROUTE) }
      },
      {
        id: 'refresh',
        area: PALETTE_AREA,
        data: {
          id: `${ID}.refresh`,
          label: 'Usage: Refresh now',
          keywords: ['usage', 'quota', 'refresh'],
          run: () => void store.refreshNow().then(() => {
            const hit = headlineWindow(store.data.get().providers, 'tightest')
            host.notify({ kind: 'info', message: hit ? `${hit.provider.name} · ${hit.window.label}: ${pctText(hit.window, store.prefs.get().show)}` : 'No plan usage reported.' })
          })
        }
      }
    ])

    ctx.registerSettingsPage?.({
      id: 'settings',
      title: 'Usage Tracker',
      icon: 'pulse',
      render: () => jsx(SettingsPage, { store })
    })
  }
}
