import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import * as sdk from './mock-sdk.mjs'

// Load the real plugin.js with its SDK import pointed at the mock.
const here = fileURLToPath(new URL('.', import.meta.url))
const src = readFileSync(new URL('../desktop/plugin.js', import.meta.url), 'utf8')
  .replace("from '@hermes/plugin-sdk'", "from './mock-sdk.mjs'")
writeFileSync(here + '.plugin.under-test.mjs', src)
const mod = await import('./.plugin.under-test.mjs')
const plugin = mod.default
const T = mod.__test__

const HOUR = 3600e3
const now = Date.now()
const iso = ms => new Date(ms).toISOString()

const OPTIONS = {
  providers: [
    { slug: 'anthropic', name: 'Anthropic', is_current: true, authenticated: true,
      usage: { windows: [
        { label: 'Session (5h)', used_percent: 38, resets_at: iso(now + 2 * HOUR), scope: 'account' },
        { label: 'Weekly', used_percent: 85, resets_at: iso(now + 50 * HOUR), scope: 'account' },
        { label: 'Weekly (Opus)', used_percent: 12, resets_at: iso(now - HOUR), scope: 'model' } // rolled over
      ] } },
    { slug: 'openai-codex', name: 'OpenAI Codex', is_current: false, authenticated: true,
      usage: { accounts: [
        { id: 'a1', label: 'work', state: 'ready', windows: [{ label: '5h', used_percent: 97, resets_at: iso(now + HOUR) }] },
        { id: 'a2', label: '', state: 'unknown', windows: [] }
      ] } },
    { slug: 'openrouter', name: 'OpenRouter', authenticated: true }, // no usage → hidden
    { slug: 'gemini', name: 'Gemini', authenticated: false, usage: { windows: [{ label: 'x', used_percent: 1 }] } }
  ]
}

test('normalizeProvider drops rolled-over windows and keeps a fixed order (session, weekly)', () => {
  const p = T.normalizeProvider(OPTIONS.providers[0], now)
  assert.deepEqual(p.windows.map(w => [w.label, w.remaining]), [['Session (5h)', 62], ['Weekly', 15]])
  assert.equal(T.normalizeProvider(OPTIONS.providers[2], now), null)
  assert.equal(T.normalizeProvider(OPTIONS.providers[3], now), null)
})

test('pooled accounts keep per-account windows and default labels', () => {
  const p = T.normalizeProvider(OPTIONS.providers[1], now)
  assert.equal(p.accounts.length, 2)
  assert.equal(p.accounts[1].label, 'Account 2')
  assert.equal(p.accounts[0].windows[0].remaining, 3)
})

const claude = (slug, extra = {}) => ({ slug, name: 'Claude', is_current: false, authenticated: true,
  usage: { windows: [
    { label: 'Session (5h)', used_percent: 40, resets_at: iso(now + 2 * HOUR) },
    { label: 'Weekly', used_percent: 20, resets_at: iso(now + 50 * HOUR) }
  ] }, ...extra })

test('duplicate windows inside one row collapse', () => {
  const row = claude('anthropic')
  row.usage.windows.push({ ...row.usage.windows[1] })
  assert.equal(T.normalizeProvider(row, now).windows.length, 2)
})

test('same login listed twice in an account pool shows once, and a lone account is flattened', () => {
  const w = claude('anthropic').usage.windows
  const row = { slug: 'anthropic', name: 'Claude', authenticated: true,
    usage: { accounts: [{ id: 'primary', label: 'me', windows: w }, { id: 'pool-1', label: 'me (pool)', windows: w }] } }
  const p = T.normalizeProvider(row, now)
  assert.equal(p.accounts, null)
  assert.equal(p.windows.length, 2)
})

test('two provider rows with identical usage merge, preferring the in-use one', () => {
  const a = T.normalizeProvider(claude('anthropic'), now)
  const b = T.normalizeProvider(claude('claude-directsdk', { is_current: true }), now)
  const merged = T.mergeProviders([a, b])
  assert.equal(merged.length, 1)
  assert.equal(merged[0].slug, 'claude-directsdk')
  const other = T.normalizeProvider(claude('x', { usage: { windows: [{ label: 'Weekly', used_percent: 99, resets_at: iso(now + HOUR) }] } }), now)
  assert.equal(T.mergeProviders([a, other]).length, 2)
})

test('merge tolerates small differences in used % and keeps history aliases', () => {
  const a = T.normalizeProvider(claude('anthropic'), now)
  const bRow = claude('claude-code', { is_current: true, name: 'Claude Code (subscription)' })
  bRow.usage.windows[0].used_percent = 41
  bRow.usage.windows[1].resets_at = iso(now + 50 * HOUR + 30e3)
  const m = T.mergeProviders([a, T.normalizeProvider(bRow, now)])
  assert.equal(m.length, 1)
  assert.equal(m[0].name, 'Claude Code (subscription)')
  assert.deepEqual(m[0].aliases, ['anthropic'])
})

test('despike removes a lone outlier but keeps real resets', () => {
  const pts = v => v.map((n, i) => [i, n])
  assert.deepEqual(T.despike(pts([10, 11, 95, 12, 13])).map(p => p[1]), [10, 11, 12, 12, 13])
  assert.deepEqual(T.despike(pts([80, 90, 5, 6, 8])).map(p => p[1]), [80, 90, 5, 6, 8])
  // 2-3 sample wide spikes that return to the same level are removed too
  assert.deepEqual(T.despike(pts([10, 10, 90, 85, 11, 12])).map(p => p[1]), [10, 10, 10, 11, 11, 12])
  assert.deepEqual(T.despike(pts([5, 6, 70, 72, 71, 6, 7])).map(p => p[1]), [5, 6, 6, 6, 6, 6, 7])
  assert.deepEqual(T.despike(pts([4, 4, 100, 100, 100, 100, 100, 5, 5])).map(p => p[1]), [4, 4, 4, 4, 5, 5, 5, 5, 5])
  // a ramp that ends in a reset (real) stays
  assert.deepEqual(T.despike(pts([10, 40, 70, 95, 2, 3])).map(p => p[1]), [10, 40, 70, 95, 2, 3])
  // a real sustained jump stays
  assert.deepEqual(T.despike(pts([5, 6, 70, 72, 71, 73, 74])).map(p => p[1]), [5, 6, 70, 72, 71, 73, 74])
})

test('empty Nous Portal payload does not make a card', () => {
  assert.equal(T.hasNousData({ available: true }), false)
  assert.equal(T.hasNousData({ available: true, total_spendable_usd: 0 }), true)
  assert.equal(T.hasNousData({ available: true, plan_bar: { total_usd: 20, spent_usd: 5, remaining_usd: 15 } }), true)
})

test('headlineWindow: current provider vs tightest overall', () => {
  const ps = OPTIONS.providers.map(r => T.normalizeProvider(r, now)).filter(Boolean)
  assert.equal(T.headlineWindow(ps, 'current').window.label, 'Weekly')
  const tight = T.headlineWindow(ps, 'tightest')
  assert.equal(tight.provider.slug, 'openai-codex')
  assert.equal(tight.window.remaining, 3)
})

test('migratePrefs: default bottom, old gauge-off maps to off, junk falls back', () => {
  assert.equal(T.migratePrefs({}).position, 'bottom')
  assert.equal(T.migratePrefs({ showComposerGauge: true }).position, 'bottom')
  assert.equal(T.migratePrefs({ showComposerGauge: false }).position, 'off')
  assert.equal(T.migratePrefs({ position: 'right', showComposerGauge: false }).position, 'right')
  assert.equal(T.migratePrefs({ position: 'left' }).position, 'bottom')
  assert.equal('showComposerGauge' in T.migratePrefs({ showComposerGauge: false }), false)
})

test('show mode: left vs used, junk falls back to left', () => {
  const w = { used: 37, remaining: 63 }
  assert.equal(T.pctText(w), '63% left')
  assert.equal(T.pctText(w, 'left'), '63% left')
  assert.equal(T.pctText(w, 'used'), '37% used')
  assert.equal(T.shownPct(w, 'used'), 37)
  assert.equal(T.migratePrefs({}).show, 'left')
  assert.equal(T.migratePrefs({ show: 'used' }).show, 'used')
  assert.equal(T.migratePrefs({ show: 'spent' }).show, 'left')
})

test('level / countdown formatting', () => {
  assert.equal(T.level(50, 20), 'ok')
  assert.equal(T.level(20, 20), 'warn')
  assert.equal(T.level(4, 20), 'critical')
  assert.equal(T.fmtCountdown(now + 2 * HOUR + 5 * 60e3, now), '2h 5m')
  assert.equal(T.fmtCountdown(now + 50 * HOUR, now), '2d 2h')
  assert.equal(T.fmtCountdown(now + 10e3, now), 'now')
})

test('history thins to one point per 5 minutes and ages out', () => {
  const ps = [T.normalizeProvider(OPTIONS.providers[0], now)]
  let h = T.appendHistory({}, ps, now)
  h = T.appendHistory(h, ps, now + 60e3) // within gap → replaces
  assert.equal(h['anthropic::Weekly'].length, 1)
  h = T.appendHistory(h, ps, now + 6 * 60e3)
  assert.equal(h['anthropic::Weekly'].length, 2)
  h = T.appendHistory(h, [], now + 8 * 24 * HOUR)
  assert.deepEqual(h, {})
})

test('crossings fire once per window per reset per level', () => {
  const ps = OPTIONS.providers.map(r => T.normalizeProvider(r, now)).filter(Boolean)
  const first = T.crossings(ps, {}, 20)
  assert.deepEqual(first.map(c => [c.window.label, c.level]).sort(), [['Weekly', 'warn'], ['work · 5h', 'critical']])
  const seen = Object.fromEntries(first.map(c => [c.key, 1]))
  assert.equal(T.crossings(ps, seen, 20).length, 0)
})

test('register() wires every surface, polls, alerts and renders', async () => {
  sdk.responses['model.options'] = OPTIONS
  sdk.responses['usage.bars'] = { available: true, plan_name: 'Plus', total_spendable_usd: 12.5,
    subscription_remaining_usd: 10, topup_remaining_usd: 2.5,
    plan_bar: { kind: 'plan', remaining_usd: 10, total_usd: 20, spent_usd: 10 } }
  sdk.responses['session.account_usage'] = { lines: ['Session: 38% used'], nous_route: false }

  const contributions = []
  const disposers = []
  const storage = new Map()
  const notes = []
  const timers = new Set()
  let disposed = false
  const ctx = {
    source: 'plugin:hermes-usage-tracker',
    register: c => { contributions.push(c); return () => { const i = contributions.indexOf(c); if (i >= 0) contributions.splice(i, 1) } },
    registerMany: cs => { contributions.push(...cs); return () => {} },
    registerSettingsPage: page => { contributions.push({ ...page, area: 'settings.plugins' }); return () => {} },
    onEvent: () => () => {},
    onDispose: fn => disposers.push(fn),
    setTimeout: (fn, ms) => { if (disposed) return () => {}; const t = setTimeout(fn, ms); t.unref(); timers.add(t); return () => clearTimeout(t) },
    setInterval: (fn, ms) => { if (disposed) return () => {}; const t = setInterval(fn, ms); t.unref(); timers.add(t); return () => clearInterval(t) },
    storage: { get: (k, d) => (storage.has(k) ? storage.get(k) : d), set: (k, v) => storage.set(k, v), remove: k => storage.delete(k) },
    os: { notify: n => { notes.push(n); return Promise.resolve(true) } }
  }
  globalThis.document = { head: { append() {} }, createElement: () => ({ dataset: {}, remove() {} }) }

  plugin.register(ctx)
  await new Promise(r => setTimeout(r, 50))

  const areas = contributions.map(c => c.area).sort()
  assert.deepEqual(areas, ['composer.underside', 'palette', 'palette', 'routes', 'settings.plugins', 'sidebar.nav', 'statusBar.right'])
  assert.ok(sdk.requests.some(([m]) => m === 'model.options'))
  assert.equal(notes.length, 2, 'two low-usage alerts')
  assert.ok(storage.get('history')['anthropic::Weekly'])

  const byArea = a => contributions.find(c => c.area === a)
  const gauge = renderToStaticMarkup(byArea('composer.underside').render())
  assert.match(gauge, /Anthropic/)
  assert.match(gauge, /Weekly · 15% left/)

  const chip = renderToStaticMarkup(byArea('statusBar.right').render())
  assert.match(chip, /15%/)
  assert.match(chip, /OpenAI Codex/)

  sdk.host.state.focusedUsage.set({ calls: 3, input: 12000, output: 3400, total: 15400, context_percent: 41, cost_usd: 0.42 })
  const page = renderToStaticMarkup(byArea('routes').render())
  for (const s of ['Anthropic', 'Nous Portal', '$12.50', 'This chat', '15.4k', '41%']) assert.ok(page.includes(s), s)

  const settings = renderToStaticMarkup(byArea('settings.plugins').render())
  assert.match(settings, /\[Current provider\]/)
  assert.match(settings, /\[Bottom\] Right sidebar Off/)

  // Default: bottom gauge, no pane.
  assert.equal(byArea('panes'), undefined)

  // Switch to the right sidebar: pane appears, bottom gauge goes away.
  const settingsEl = byArea('settings.plugins').render()
  const setPosition = v => settingsEl.props.store.setPrefs({ position: v })
  setPosition('right')
  const pane = byArea('panes')
  assert.ok(pane, 'pane registered')
  assert.deepEqual(pane.data, { placement: 'right', width: '300px' })
  const paneHtml = renderToStaticMarkup(pane.render())
  for (const s of ['Anthropic', 'OpenAI Codex', 'Open full tracker', '$12.50']) assert.ok(paneHtml.includes(s), s)
  assert.equal(renderToStaticMarkup(byArea('composer.underside').render()), '')
  assert.equal(storage.get('prefs').position, 'right')

  // Off: neither.
  setPosition('off')
  assert.equal(byArea('panes'), undefined)
  assert.equal(renderToStaticMarkup(byArea('composer.underside').render()), '')

  // Back to bottom.
  setPosition('bottom')
  assert.equal(byArea('panes'), undefined)
  assert.match(renderToStaticMarkup(byArea('composer.underside').render()), /15% left/)

  // Show as % used: every readout counts up instead of down; the bar is unchanged.
  assert.match(renderToStaticMarkup(byArea('settings.plugins').render()), /\[% left\] % used/)
  settingsEl.props.store.setPrefs({ show: 'used' })
  assert.match(renderToStaticMarkup(byArea('composer.underside').render()), /Weekly · 85% used/)
  const usedChip = renderToStaticMarkup(byArea('statusBar.right').render())
  assert.match(usedChip, />85%</)
  assert.match(usedChip, /Session \(5h\)[\s\S]*38% used/)
  assert.doesNotMatch(usedChip, /% left/)
  assert.equal(storage.get('prefs').show, 'used')
  settingsEl.props.store.setPrefs({ show: 'left' })
  assert.match(renderToStaticMarkup(byArea('composer.underside').render()), /15% left/)

  // "In use" follows the focused chat: switching chats re-reads model.options for that session.
  sdk.host.state.focusedSessionId.set('sess-opus')
  await new Promise(r => setTimeout(r, 50))
  assert.deepEqual(sdk.requests.filter(([m]) => m === 'model.options').at(-1)[1], { session_id: 'sess-opus' })

  // An unknown session falls back to the config default instead of failing the refresh.
  sdk.responses['model.options'] = params => { if (params.session_id) throw new Error('unknown session'); return OPTIONS }
  sdk.host.state.focusedSessionId.set('sess-gone')
  await new Promise(r => setTimeout(r, 50))
  assert.deepEqual(sdk.requests.filter(([m]) => m === 'model.options').at(-1)[1], {})
  assert.match(renderToStaticMarkup(byArea('composer.underside').render()), /Anthropic/)
  sdk.responses['model.options'] = OPTIONS
  sdk.host.state.focusedSessionId.set(null)

  disposed = true
  for (const t of timers) { clearTimeout(t); clearInterval(t) }
  for (const d of disposers) d()
})
