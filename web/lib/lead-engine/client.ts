// The lead engine's small HTTP API (GetFoolish/dazl-qa#24): start a search, read it, stop it. A separate service that finds leads;
// this app asks it only when LEAD_ENGINE_URL and LEAD_ENGINE_TOKEN are both set (off by default). Nothing here logs: not the token,
// not the request, not a lead. An error carries the step and the HTTP status only, never a body or a header.
export interface LeadEngineConfig { url: string; token: string }

// Both settings, or the engine is not used at all. The address must be https: the token goes in a header on every request.
export function leadEngineConfig(env: Record<string, string | undefined> = process.env): LeadEngineConfig | null {
  const raw = (env.LEAD_ENGINE_URL ?? '').trim(), token = (env.LEAD_ENGINE_TOKEN ?? '').trim()
  if (!raw || !token) return null
  const url = URL.parse(raw)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    console.error('LEAD_ENGINE_URL is not a plain https address - the lead engine is not used')
    return null
  }
  return { url: url.href.replace(/\/+$/, ''), token }
}

export type EngineStep = 'start' | 'view' | 'stop'
// status: the engine's HTTP answer when it gave one; undefined for a request that got no readable answer (network, timeout, not JSON).
export class LeadEngineError extends Error {
  step: EngineStep
  status: number | undefined
  constructor(step: EngineStep, status?: number) {
    super(`lead_engine_${step}${status === undefined ? '' : `_${status}`}`)
    this.step = step
    this.status = status
  }
}

// One request's limit. With the wait between polls it stays far inside the window after which a quiet scan is reaped
// (lib/scan/store.ts MIN_STALE_RUNNING_S; test/lead-engine.test.ts holds the two together).
export const ENGINE_REQUEST_TIMEOUT_MS = 20_000
const SEARCH_ID = /^[a-f0-9]{6,64}$/

export interface EngineStart { customer: string; request: string; want: number; idempotencyKey: string }
export interface LeadEngineClient {
  start(input: EngineStart): Promise<string>
  view(id: string): Promise<Record<string, unknown>>
  stop(id: string): Promise<void>
}

export function leadEngineClient(cfg: LeadEngineConfig, fetchImpl: typeof fetch = fetch): LeadEngineClient {
  const call = async (step: EngineStep, method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: unknown }> => {
    let res: Response
    try {
      // redirect: 'error' - the token is for this address only and never follows the engine somewhere else.
      res = await fetchImpl(cfg.url + path, { method, redirect: 'error', signal: AbortSignal.timeout(ENGINE_REQUEST_TIMEOUT_MS),
        headers: { authorization: `Bearer ${cfg.token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    } catch { throw new LeadEngineError(step) }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new LeadEngineError(step, res.status) }
    try { return { status: res.status, json: await res.json() } } catch { throw new LeadEngineError(step) }
  }
  const check = (id: string, step: EngineStep) => { if (!SEARCH_ID.test(id)) throw new LeadEngineError(step) }
  return {
    // The idempotency key makes a repeated start return the search the first one started (the engine keeps it a day).
    async start({ customer, request, want, idempotencyKey }) {
      const { json } = await call('start', 'POST', '/searches', { customer, request, mode: 'leads', want }, { 'idempotency-key': idempotencyKey })
      const id = json && typeof json === 'object' ? (json as { id?: unknown }).id : null
      if (typeof id !== 'string' || !SEARCH_ID.test(id)) throw new LeadEngineError('start')
      return id
    },
    async view(id) {
      check(id, 'view')
      const { json } = await call('view', 'GET', `/searches/${id}`)
      if (!json || typeof json !== 'object' || Array.isArray(json) || typeof (json as { status?: unknown }).status !== 'string') throw new LeadEngineError('view')
      return json as Record<string, unknown>
    },
    async stop(id) {
      check(id, 'stop')
      await call('stop', 'POST', `/searches/${id}/stop`, {})
    },
  }
}
