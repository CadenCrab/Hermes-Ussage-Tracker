// Minimal stand-in for @hermes/plugin-sdk: enough to load, register and render the plugin.
import { createElement as h, useSyncExternalStore } from 'react'

export function atom(value) {
  const subs = new Set()
  return {
    get: () => value,
    set(v) { value = v; for (const s of subs) s(v) },
    subscribe(fn) { subs.add(fn); fn(value); return () => subs.delete(fn) },
    listen(fn) { subs.add(fn); return () => subs.delete(fn) }
  }
}
export function useValue(a) {
  return useSyncExternalStore(fn => a.listen(fn), a.get, a.get)
}

const passthrough = name => ({ children, asChild, ...rest }) => h('div', { 'data-mock': name }, children)
export const Button = ({ children, variant, size, ...rest }) => h('button', rest, children)
export const Popover = passthrough('Popover')
export const PopoverTrigger = passthrough('PopoverTrigger')
export const PopoverContent = passthrough('PopoverContent')
export const Tip = passthrough('Tip')
export const ToggleRow = ({ label, checked }) => h('div', null, `${label}: ${checked}`)
export const ListRow = ({ title, action }) => h('div', null, title, action)
export const SegmentedControl = ({ value, options }) => h('div', null, options.map(o => (o.id === value ? `[${o.label}]` : o.label)).join(' '))
export const icons = { Activity: () => h('svg') }

export const COMPOSER_AREAS = { underside: 'composer.underside' }
export const PALETTE_AREA = 'palette'
export const PANES_AREA = 'panes'
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const STATUSBAR_AREAS = { left: 'statusBar.left', right: 'statusBar.right' }

export const requests = []
export const responses = {}
export const toasts = []
export const navigations = []
export const host = {
  state: {
    focusedUsage: atom(null),
    model: atom('claude-opus-5-5'),
    focusedSessionId: atom(null),
    gateway: atom('open')
  },
  async request(method, params) {
    requests.push([method, params])
    const r = responses[method]
    if (r instanceof Error) throw r
    return typeof r === 'function' ? r(params) : r
  },
  notify(t) { toasts.push(t) },
  navigate(p) { navigations.push(p) }
}
