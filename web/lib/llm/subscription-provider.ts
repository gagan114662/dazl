// The operator's subscription link (ops/hermes_buyer_gateway.py): one bounded Anthropic completion per request, made on the
// operator's subscription on another host. No API key is sent and nothing here ever calls api.anthropic.com, so a call through
// the link cannot bill an API key. It is used only when the link's address, its token and the subscription switch are all set;
// a link that is down, or that does not state the bounded subscription contract, fails the call - it never falls back to a key.
import { ProviderError, type DetailedCompletion, type Provider } from './provider.ts'
import { SpendRefused } from './spend-guard.ts'
import { configuredTimeoutMs } from './timeout-env.ts'
import { modelCostUsd, reserveScanSpend, servedCostUsd } from '../scan/spend-cap.ts'

export const SUBSCRIPTION_MODEL = 'claude-sonnet-4-6'
const LINK_MAX_TOKENS = 4096
const LINK_MAX_PROMPT_BYTES = 32000

export interface SubscriptionLink { url: string; token: string }
export function subscriptionLink(env: Record<string, string | undefined> = process.env): SubscriptionLink | null {
  const raw = env.HERMES_GATEWAY_URL?.trim(), token = env.DAZL_HERMES_GATEWAY_TOKEN?.trim()
  if (!raw || !token || env.DAZL_HERMES_SEARCH !== '1') return null
  let u: URL
  try { u = new URL(raw) } catch { return null }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null
  if (u.pathname === '/' || !u.pathname) u.pathname = '/api/hermes/analyze'
  return { url: u.toString(), token }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)

async function linkCompletion(prompt: string, fetchImpl: typeof fetch, maxTokens: number): Promise<DetailedCompletion> {
  const link = subscriptionLink()
  if (!link) throw new ProviderError('retry', 'subscription_link_missing', 'none')
  if (Buffer.byteLength(prompt, 'utf8') > LINK_MAX_PROMPT_BYTES) throw new SpendRefused('model_input_too_large')
  if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > LINK_MAX_TOKENS) throw new SpendRefused('model_output_too_large')
  const hold = await reserveScanSpend('llm.anthropic', () => modelCostUsd(SUBSCRIPTION_MODEL, prompt, maxTokens))
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${link.token}` }
  const timeout = () => AbortSignal.timeout(configuredTimeoutMs(process.env.DAZL_SUBSCRIPTION_LINK_TIMEOUT_MS, 120_000, 'DAZL_SUBSCRIPTION_LINK_TIMEOUT_MS'))
  try {
    const health = await fetchImpl(new URL('/health', link.url), { headers, signal: AbortSignal.timeout(10_000) })
    const c = health.ok ? await health.json() as Record<string, unknown> : null
    if (!c || c.subscription_auth !== true || c.completion_contract !== 'single-anthropic-v1' || c.model !== SUBSCRIPTION_MODEL || c.max_tokens !== LINK_MAX_TOKENS || c.tool_calls !== false || c.retries !== 0) throw new Error('unbounded')
  } catch { await hold?.settle(0); throw new ProviderError('retry', 'subscription_link_unavailable', 'none') } // nothing was sent
  let res: Response
  try {
    res = await fetchImpl(link.url, { method: 'POST', headers, body: JSON.stringify({ prompt, model: SUBSCRIPTION_MODEL, max_tokens: maxTokens }), signal: timeout() })
  } catch { hold?.uncertain(); throw new ProviderError('retry', 'subscription_link_failed', 'uncertain') }
  if (!res.ok) {
    if (res.status >= 500) { hold?.uncertain(); throw new ProviderError('retry', 'subscription_link_failed', 'uncertain', res.status) }
    await hold?.settle(null); hold?.rejected(res.status)
    throw new ProviderError('retry', 'subscription_link_refused', 'rejected', res.status)
  }
  let data: Record<string, unknown>
  try { data = await res.json() as Record<string, unknown> } catch { hold?.uncertain(); throw new ProviderError('retry', 'subscription_link_unreadable', 'uncertain') }
  const u = (data.usage ?? {}) as Record<string, unknown>
  const usage = { input_tokens: num(u.input_tokens), output_tokens: num(u.output_tokens), cache_read_input_tokens: num(u.cache_read_input_tokens), cache_creation_input_tokens: num(u.cache_creation_input_tokens) }
  for (const k of Object.keys(usage) as (keyof typeof usage)[]) if (usage[k] === undefined) delete usage[k]
  const out: DetailedCompletion = {
    text: typeof data.response === 'string' ? data.response : typeof data.text === 'string' ? data.text : '',
    model: typeof data.model === 'string' ? data.model : null,
    ...(Object.keys(usage).length ? { usage } : {}),
    ...(typeof data.stop_reason === 'string' ? { stop: data.stop_reason } : {}),
  }
  if (hold) await hold.settle(servedCostUsd(out.model, out.usage))
  return out
}

// The key argument is ignored on purpose: the link authenticates with its own token and holds the subscription itself.
export const subscriptionProvider: Provider = {
  async research() { throw new SpendRefused('research_unbounded') },
  configuredModel: () => SUBSCRIPTION_MODEL,
  completeDetailed: (_key, prompt, fetchImpl = fetch, maxTokens = 10) => linkCompletion(prompt, fetchImpl, maxTokens),
  complete: async (_key, prompt, fetchImpl = fetch, maxTokens = 10) => (await linkCompletion(prompt, fetchImpl, maxTokens)).text,
}
