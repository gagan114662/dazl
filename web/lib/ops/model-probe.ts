// The optional active check behind deep health (GetFoolish/dazl-qa#31, #32): when nothing is running, is the app's own
// model key still accepted? One request that spends nothing (the provider's list of models), never a completion.
//
// Off by default. DAZL_HEALTH_MODEL_PROBE names the provider to ask ('anthropic'); unset, empty, or a name with no
// adapter here means off and the provider is never called. DAZL_HEALTH_MODEL_PROBE_EVERY_S (60 to 3600, default 300)
// is the least time between two requests; the deep health check keeps the answer in between (lib/ops/health-deep.ts).
//
// Provider-neutral: no vendor SDK. A provider is one ModelProbeAdapter: which environment variable holds the app's key
// for it, and the address and headers of a request that costs nothing. What the answer means is decided by the shared
// reading in lib/llm/provider-outcome.ts (status and the provider's own error envelope), so a new provider needs an
// adapter only.
//
// What it can and cannot show. An invalid key (the provider's own 401) shows on any provider. Whether an account that is OUT OF
// CREDIT is refused on a no-cost request is the provider's choice and is not verified here: a provider that still
// lists models for an empty account answers 'ok', and only the record of real calls (model-credential.ts) shows the
// empty account. An answer that is neither (a rate limit, a server fault, no answer in time) is 'inconclusive':
// never red, and it does not replace an earlier refusal.
//
// Never hangs: the request is aborted at timeoutMs and the wait itself ends then, whatever the transport does.
// Nothing of the key or of the provider's answer is returned: one of four fixed words.
import { readProviderOutcome } from '../llm/provider-outcome.ts'
import { credentialOutcome, type RefusalClass } from './model-credential.ts'

export interface ModelProbeAdapter {
  // the environment variable that holds the app's own key for this provider
  keyEnv: string
  // a request that spends nothing; GET, no body
  request(key: string): { url: string; headers: Record<string, string> }
}
export const MODEL_PROBE_ADAPTERS: Record<string, ModelProbeAdapter> = {
  anthropic: { keyEnv: 'DAZL_TRIAL_ANTHROPIC_KEY', request: key => ({ url: 'https://api.anthropic.com/v1/models?limit=1', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }) },
}
export const MODEL_PROBE_EVERY_S = 300
export const MODEL_PROBE_TIMEOUT_MS = 1500
// a refused permission on a no-cost request says nothing about the paid one: inconclusive
export type ModelProbeResult = 'ok' | Exclude<RefusalClass, 'permission_denied'> | 'inconclusive'

export interface ModelProbeSettings { adapter: ModelProbeAdapter; key: string | null; everyMs: number }
// null = switched off
export function modelProbeSettings(env: Record<string, string | undefined>, adapters: Record<string, ModelProbeAdapter> = MODEL_PROBE_ADAPTERS): ModelProbeSettings | null {
  const name = (env.DAZL_HEALTH_MODEL_PROBE ?? '').trim().toLowerCase()
  if (!name || !Object.prototype.hasOwnProperty.call(adapters, name)) return null
  const adapter = adapters[name]!
  const every = Number((env.DAZL_HEALTH_MODEL_PROBE_EVERY_S ?? '').trim() || MODEL_PROBE_EVERY_S)
  const everyS = Number.isFinite(every) ? Math.min(3600, Math.max(60, Math.floor(every))) : MODEL_PROBE_EVERY_S
  return { adapter, key: env[adapter.keyEnv]?.trim() || null, everyMs: everyS * 1000 }
}

export async function probeModelKey(adapter: ModelProbeAdapter, key: string, fetchImpl: typeof fetch, timeoutMs: number = MODEL_PROBE_TIMEOUT_MS): Promise<ModelProbeResult> {
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<'inconclusive'>(r => { timer = setTimeout(() => { abort.abort(); r('inconclusive') }, timeoutMs) })
  const ask = (async (): Promise<ModelProbeResult> => {
    try {
      const req = adapter.request(key)
      const res = await fetchImpl(req.url, { method: 'GET', headers: req.headers, redirect: 'error', cache: 'no-store', signal: abort.signal })
      const c = credentialOutcome(await readProviderOutcome(res, { waitMs: timeoutMs }))
      return c === null || c === 'permission_denied' ? 'inconclusive' : c
    } catch { return 'inconclusive' }   // the error may quote the request: it is not kept or reported
  })()
  try { return await Promise.race([ask, late]) } finally { clearTimeout(timer) }
}
