// The operator's subscription link (ops/hermes_buyer_gateway.py): one bounded Anthropic completion per request, made on the
// operator's subscription on another host. No API key is sent and nothing here ever calls api.anthropic.com, so a call through
// the link cannot bill an API key. It is used only when the link's address, its token and the subscription switch are all set;
// a link that is down, or that does not state the bounded subscription contract, fails the call - it never falls back to a key.
import { ProviderError, type CompletionUsage, type DetailedCompletion, type Provider } from './provider.ts'
import { markSubscriptionCompletion, SpendRefused } from './spend-guard.ts'
import { connectionLost, waitForGateway } from './gateway-outage.ts'
import { gatewayBusy, gatewayBusyPause, GATEWAY_BUSY_RETRIES, provenProviderLimit } from './gateway-busy.ts'
import { configuredTimeoutMs } from './timeout-env.ts'
import { modelCostUsd, reserveScanSpend, servedCostUsd, subscriptionEstimateUsd } from '../scan/spend-cap.ts'
import { CODEX_MODEL, CODEX_TRANSPORT, PLANS_TRANSPORT, onChatgptTest } from './chatgpt-test.ts'
import { apiKeyAccess } from './model-access.ts'

export const SUBSCRIPTION_MODEL = 'claude-sonnet-4-6'
const LINK_MAX_TOKENS = 4096
const LINK_MAX_PROMPT_BYTES = 32000

export interface SubscriptionLink { url: string; token: string }
export function subscriptionLink(env: Record<string, string | undefined> = process.env): SubscriptionLink | null {
  const raw = env.HERMES_GATEWAY_URL?.trim(), token = env.DAZL_HERMES_GATEWAY_TOKEN?.trim()
  if (!raw || !token || env.DAZL_HERMES_SEARCH !== '1' || apiKeyAccess(env)) return null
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
  const codex = onChatgptTest() // the operator's own test accounts: the link's Codex transport (lib/llm/chatgpt-test.ts)
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${link.token}` }
  let handover = false // the link takes 'plans': Claude first, ChatGPT when Claude is at its limit (ops/hermes_buyer_gateway.py plans_complete)
  let subscription = false
  const healthUrl = new URL('/health', link.url)
  const check = async () => {
    const health = await fetchImpl(healthUrl, { headers, signal: AbortSignal.timeout(10_000) })
    const c = health.ok ? await health.json() as Record<string, unknown> : null
    if (!c || (codex ? c.codex_test !== true : c.subscription_auth !== true) || c.completion_contract !== 'single-anthropic-v1' || c.model !== SUBSCRIPTION_MODEL || c.max_tokens !== LINK_MAX_TOKENS || c.tool_calls !== false || c.retries !== 0) throw new Error('unbounded')
    return c
  }
  try {
    let c: Record<string, unknown>
    // A gateway being restarted refuses connections for a while: wait for it before the step fails (lib/llm/gateway-outage.ts, #2124).
    try { c = await check() } catch (e) {
      if (!connectionLost(e) || !await waitForGateway(hold ?? link, healthUrl, headers)) throw e
      c = await check()
    }
    handover = codex && c.plan_handover === true
    subscription = codex ? handover && (c.subscription_auth === true || c.claude_code === true) : c.subscription_auth === true
  } catch { await hold?.settle(0); throw new ProviderError('retry', 'subscription_link_unavailable', 'none') } // nothing was sent
  const markTransportLoss = async () => {
    if (codex && !handover) hold?.uncertain()
    else await hold?.uncertainDurable()
  }
  let res: Response, busy: string | null = null
  for (let retry = 0; ; retry++) {
    try {
      const ms = configuredTimeoutMs(process.env.DAZL_SUBSCRIPTION_LINK_TIMEOUT_MS, 120_000, 'DAZL_SUBSCRIPTION_LINK_TIMEOUT_MS')
      const budget = Math.max(1, Math.floor(ms))
      const dispatchHeaders = { ...headers, 'X-Dazl-Deadline-Ms': String(Date.now() + budget) }
      res = await fetchImpl(link.url, { method: 'POST', headers: dispatchHeaders, body: JSON.stringify({ prompt, model: SUBSCRIPTION_MODEL, max_tokens: maxTokens, ...(codex ? { transport: handover ? PLANS_TRANSPORT : CODEX_TRANSPORT } : {}) }), signal: AbortSignal.timeout(budget) })
    } catch { await markTransportLoss(); throw new ProviderError('retry', 'subscription_link_failed', 'uncertain') }
    busy = await gatewayBusy(res)
    if (!busy || retry >= GATEWAY_BUSY_RETRIES) break
    await gatewayBusyPause(retry)
  }
  if (busy) { await hold?.settle(0); throw new ProviderError('retry', 'subscription_link_busy', 'none') } // no model call was made
  if (!res.ok) {
    if (res.status >= 500) { await markTransportLoss(); throw new ProviderError('retry', 'subscription_link_failed', 'uncertain', res.status) }
    const limit = await provenProviderLimit(res)
    await hold?.settle(limit ? 0 : null); hold?.rejected(res.status, limit)
    throw new ProviderError('retry', 'subscription_link_refused', 'rejected', res.status)
  }
  let data: Record<string, unknown>
  try {
    data = await res.json() as Record<string, unknown>
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('subscription_link_unreadable')
  } catch {
    if (codex && !handover) {
      const settlement = hold?.settle(null)
      hold?.uncertain()
      await settlement
    } else await markTransportLoss()
    throw new ProviderError('retry', 'subscription_link_unreadable', 'uncertain')
  }
  const u = (data.usage ?? {}) as Record<string, unknown>
  const usage = { input_tokens: num(u.input_tokens), output_tokens: num(u.output_tokens), cache_read_input_tokens: num(u.cache_read_input_tokens), cache_creation_input_tokens: num(u.cache_creation_input_tokens) }
  for (const k of Object.keys(usage) as (keyof typeof usage)[]) if (usage[k] === undefined) delete usage[k]
  const out: DetailedCompletion = {
    text: typeof data.response === 'string' ? data.response : typeof data.text === 'string' ? data.text : '',
    model: typeof data.model === 'string' ? data.model : null,
    ...(Object.keys(usage).length ? { usage } : {}),
    ...(typeof data.stop_reason === 'string' ? { stop: data.stop_reason } : {}),
  }
  const codexAnswer = codex && out.model === CODEX_MODEL
  // Price the raw receipt before filtering fields for consumers of DetailedCompletion.
  const subscriptionAnswer = subscription && !codexAnswer
  const cost = codexAnswer ? 0 : subscriptionAnswer ? subscriptionEstimateUsd(out.model, data.usage as CompletionUsage | undefined) : servedCostUsd(out.model, out.usage)
  if (subscriptionAnswer) {
    if (data.refusal || data.error || out.stop === 'refusal') {
      hold?.rejected(res.status)
      await hold?.settle(null)
      throw new ProviderError('retry', 'subscription_link_refused', 'rejected', res.status)
    }
    if (!out.text.trim() || cost === null) {
      const settlement = hold?.settle(null)
      hold?.uncertain()
      await settlement
      throw new ProviderError('retry', out.text.trim() ? 'subscription_link_usage_unknown' : 'subscription_link_unreadable', 'uncertain')
    }
    markSubscriptionCompletion(out, cost)
  }
  await hold?.settle(subscription ? 0 : cost, subscriptionAnswer && cost !== null ? { estimateUsd: cost } : undefined)
  return out
}

// The key argument is ignored on purpose: the link authenticates with its own token and holds the subscription itself.
export const subscriptionProvider: Provider = {
  async research() { throw new SpendRefused('research_unbounded') },
  configuredModel: () => SUBSCRIPTION_MODEL,
  completeDetailed: (_key, prompt, fetchImpl = fetch, maxTokens = 10) => linkCompletion(prompt, fetchImpl, maxTokens),
  complete: async (_key, prompt, fetchImpl = fetch, maxTokens = 10) => (await linkCompletion(prompt, fetchImpl, maxTokens)).text,
}

// The providers a scan's model steps use. A search that runs on the subscription (Hermes search) holds no API key, so its
// other steps go through the link as well; the vendor's token counter (an API call that needs a key) is not used there.
// An injected provider set (tests, traces) and a deployment without the link are returned unchanged.
export function scanModelProviders<T extends Record<string, Provider>>(base: T, o: { injected: boolean; subscriptionSearch: boolean }, env: Record<string, string | undefined> = process.env): { providers: T; countTokens: boolean } {
  if (o.injected || !o.subscriptionSearch || !subscriptionLink(env)) return { providers: base, countTokens: true }
  return { providers: { ...base, anthropic: subscriptionProvider }, countTokens: false }
}

// Whose model a fit check uses: the subscription link when it is configured (the account's key is not even read), otherwise
// the account's own key as before. The apiKey of the link is a label for the "has access" check, never a credential.
export interface ModelAccess { vendor: 'anthropic' | 'openai' | null; provider: Provider | null; apiKey: string | null }
export function fitCheckAccess(own: () => ModelAccess, env: Record<string, string | undefined> = process.env): ModelAccess {
  return subscriptionLink(env) ? { vendor: 'anthropic', provider: subscriptionProvider, apiKey: 'subscription-link' } : own()
}
