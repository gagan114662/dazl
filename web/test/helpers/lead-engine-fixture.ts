// A scripted lead engine for tests (GetFoolish/dazl-qa#24): the three addresses lib/lead-engine/client.ts calls, answered from a script.
// Every organisation, person and address is invented; nothing leaves the process.
import { leadEngineClient } from '../../lib/lead-engine/client.ts'

export const TOKEN = 'fixture-engine-token-not-a-secret'
export const cfg = { url: 'https://engine.example.test/dazl', token: TOKEN }
export const SID = 'abc123def456'

// One accepted lead as the engine stores it (the operator's view of a search).
export const record = (over: Record<string, unknown> = {}) => ({
  grade: 'hot', organisation: 'Northfield Dental Group', organisation_domain: 'northfield-dental.example.com', why_fit: 'A dental group opening a second clinic.',
  reason: { url: 'https://northfield-dental.example.com/news/second-clinic', quote: 'Northfield Dental Group opens its second clinic this spring.', date_text: 'March 3, 2026' },
  fit: null, person: { name: 'Avery Sample', role: 'Practice Manager', url: 'https://northfield-dental.example.com/team' },
  profile_url: null, unconfirmed_requirements: [],
  checks: { reason: { ok: true, date_printed: true, date_certain: true, age_days: 12, date_iso: '2026-03-03', stale: false }, person: { ok: true, role_printed: true },
    profile: { ok: false }, email: { ok: false, basis: 'none' }, phone: { ok: false } },
  ...over,
})
export const view = (over: Record<string, unknown> = {}) => ({
  id: SID, status: 'finished', problems: [], leads: [record()],
  spent_usd: { web_search: 0.3, reason_hunt: 0.1, measured_total: 0.4, not_measured: ['the researchers\' own turns'] },
  researcher_estimate: { note: 'an estimate', at_least_usd: 0.25 },
  ...over,
})

// The same search from an engine with no model prices set: it gives no at_least_usd at all (server.py researcher_estimate).
export const viewNoEstimate = (over: Record<string, unknown> = {}) => view({ researcher_estimate: { note: 'an estimate' }, ...over })
// What the engine does NOT send today (its not_measured list is never empty): a search whose whole cost was measured.
export const viewMeasured = (over: Record<string, unknown> = {}) => view({ spent_usd: { web_search: 0.3, reason_hunt: 0.1, measured_total: 0.4, not_measured: [] }, researcher_estimate: { note: 'an estimate' }, ...over })

export type Call = { method: string; path: string; headers: Record<string, string>; body: unknown }
// A scripted engine: each GET of the search answers with the next view (the last one repeats); a number is an HTTP status with no view.
export function engine(script: { start?: number | { id?: unknown }; views?: (Record<string, unknown> | number)[]; stop?: number; afterStop?: Record<string, unknown>; onView?: (n: number) => void }) {
  const calls: Call[] = []
  let seen = 0, stopped = false
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET'
    calls.push({ method, path: url.pathname, headers: Object.fromEntries(new Headers(init?.headers).entries()), body: init?.body ? JSON.parse(String(init.body)) : null })
    if (method === 'POST' && url.pathname === '/dazl/searches') {
      const s = script.start ?? { id: SID }
      return typeof s === 'number' ? json(s, { error: 'refused' }) : json(202, s)
    }
    if (method === 'POST' && url.pathname.endsWith('/stop')) { stopped = (script.stop ?? 200) === 200; return json(script.stop ?? 200, { ok: true, status: 'stopping' }) }
    script.onView?.(seen)
    if (stopped && script.afterStop) return json(200, script.afterStop)
    const views = script.views ?? [view()]
    const v = views[Math.min(seen++, views.length - 1)]
    return typeof v === 'number' ? json(v, { error: 'no' }) : json(200, v)
  }
  return { calls, fetchImpl, client: leadEngineClient(cfg, fetchImpl), posts: () => calls.filter(c => c.method === 'POST' && c.path === '/dazl/searches').length, stops: () => calls.filter(c => c.path.endsWith('/stop')).length }
}
