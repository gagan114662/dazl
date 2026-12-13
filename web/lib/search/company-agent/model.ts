// How a company agent's turn reaches the model: one bounded completion at the completion service (ops/hermes_buyer_gateway.py),
// on the research model, at the effort the settings name, through the governor.
//   - Before any call the service must state the bounded contract and offer this model at this effort and these sizes;
//     otherwise nothing is sent (there is no second provider and no fallback).
//   - Each call is reserved on the search's spending limit at its worst case first and settled at what the provider reported,
//     at the model's listed price (lib/scan/spend-cap.ts), exactly as the search's other model calls are.
//   - The provider refusing a call for now (a rate limit, an overloaded provider) is handed to the governor as RateLimited: it
//     waits and asks again. A call the service could not complete for another passing reason is asked again a few times.
//   - The prompt goes with the places where it repeats what was sent before: cache_prefix_chars (the opening every agent of
//     the search shares) and, when the service says it takes them, cache_breakpoints (where the newest earlier turns ended).
import type { DiscoverUsage } from '../../discover/agent.ts'
import { SpendRefused } from '../../llm/spend-guard.ts'
import { modelCostUsd, reserveScanSpend, servedCostUsd } from '../../scan/spend-cap.ts'
import { ModelReplyInvalid, type AskModel, type ModelAnswer } from './agent.ts'
import type { CompanyAgentConfig } from './config.ts'
import { RateLimited, type Governor } from './governor.ts'
import { BREAKPOINTS_WITH_PREFIX } from './prompt.ts'

export const TURN_KIND = 'company_agent_turn'
/** The completion service could not be used for research at all (not there, not the bounded contract, not this model). */
export class ResearchModelUnavailable extends Error {
  /** not this company's failure: no company of the search can be researched */
  readonly fatal = true
  constructor(why: string) { super(why); this.name = 'ResearchModelUnavailable' }
}

export interface ModelDeps {
  /** the completion service's address and its bearer token */
  url: string
  token: string
  governor: Governor
  /** the search's own count of what it used, and its spending limit (Infinity: none) */
  usage: DiscoverUsage
  maxUsd: number
  /** told about every completed call, for the search's per-step record */
  meter?: (usd: number, inputTokens: number, outputTokens: number) => void
  fetch?: typeof fetch
  /** whether the service must be on the operator's subscription (as the search's other research steps require) */
  subscriptionOnly?: boolean
}
interface Contract { prompt_cache: boolean; breakpoints: boolean }

const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal.aborted) { reject(signal.reason); return }
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
  const stop = () => { clearTimeout(timer); reject(signal.reason) }
  signal.addEventListener('abort', stop, { once: true })
})

export function gatewayModel(cfg: CompanyAgentConfig, deps: ModelDeps): AskModel {
  const call = deps.fetch ?? fetch
  const analyze = new URL(deps.url)
  if (!['http:', 'https:'].includes(analyze.protocol) || analyze.username || analyze.password) throw new ResearchModelUnavailable('hermes_endpoint_invalid')
  if (analyze.pathname === '/' || !analyze.pathname) analyze.pathname = '/api/hermes/analyze'
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${deps.token}` }

  // Asked once a search: the service's own statement of what it does. A service that does not state it is not used.
  let contract: Promise<Contract> | null = null
  const readContract = async (signal: AbortSignal): Promise<Contract> => {
    const response = await call(new URL('/health', analyze), { headers, signal }).catch(error => { throw signal.aborted ? error : Object.assign(new Error('gateway_unreachable', { cause: error }), { passing: true }) })
    if (!response.ok) throw response.status >= 500 ? Object.assign(new Error('gateway_unavailable'), { passing: true }) : new ResearchModelUnavailable('gateway_refused_' + response.status)
    const c = await response.json() as Record<string, unknown>, r = (c.research && typeof c.research === 'object' ? c.research : {}) as Record<string, unknown>
    if (c.completion_contract !== 'single-anthropic-v1' || c.tool_calls !== false || c.retries !== 0 || c.structured_outputs !== true) throw new ResearchModelUnavailable('gateway_unbounded')
    if (deps.subscriptionOnly !== false && c.subscription_auth !== true) throw new ResearchModelUnavailable('subscription_auth_required')
    if (r.model !== cfg.model || !Array.isArray(c.models) || !c.models.includes(cfg.model)) throw new ResearchModelUnavailable('research_model_not_offered')
    if (!Array.isArray(r.efforts) || !r.efforts.includes(cfg.effort)) throw new ResearchModelUnavailable('research_effort_not_offered')
    if (typeof r.max_tokens !== 'number' || r.max_tokens < cfg.maxTokens || typeof r.prompt_max_bytes !== 'number' || r.prompt_max_bytes < cfg.promptBytes) throw new ResearchModelUnavailable('research_limits_too_small')
    return { prompt_cache: c.prompt_cache === true, breakpoints: c.cache_breakpoints === true || (typeof c.cache_breakpoints === 'number' && c.cache_breakpoints >= 1) }
  }

  const once = async (prompt: string, opts: { prefixChars: number; breakpoints: number[]; signal: AbortSignal }): Promise<ModelAnswer> => {
    if (Buffer.byteLength(prompt, 'utf8') > cfg.promptBytes + 4096) throw new Error('model_input_too_large')
    // The search's own ceiling first, then the reservation on its ledger: the same two steps every model call of a search takes.
    const worstCase = modelCostUsd(cfg.model, prompt, cfg.maxTokens)
    if (deps.maxUsd !== Infinity && !(Number.isFinite(deps.maxUsd) && deps.maxUsd > 0 && deps.usage.usd + worstCase <= deps.maxUsd)) throw new SpendRefused('scan_spend_cap')
    const hold = await reserveScanSpend('llm.anthropic', () => worstCase)
    let settled = false, dispatched = false
    try {
      const c = await (contract ??= readContract(opts.signal).catch(error => { contract = null; throw error }))
      const prefix = c.prompt_cache && opts.prefixChars > 0 ? opts.prefixChars : 0
      const places = prefix && c.breakpoints ? opts.breakpoints.filter(b => b > prefix).slice(-(BREAKPOINTS_WITH_PREFIX - 1)) : []
      const body = { prompt, model: cfg.model, effort: cfg.effort, max_tokens: cfg.maxTokens, response_kind: TURN_KIND, ...(prefix ? { cache_prefix_chars: prefix } : {}), ...(places.length ? { cache_breakpoints: places } : {}) }
      dispatched = true
      const response = await call(analyze, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.any([opts.signal, AbortSignal.timeout(cfg.callTimeoutMs)]) })
      if (!response.ok) {
        const said = await response.json().catch(() => ({})) as { error?: unknown; provider_status?: unknown; retry_after_s?: unknown }
        const provider = typeof said.provider_status === 'number' ? said.provider_status : null
        // A refusal costs nothing: the reservation is given back whatever kind it was.
        await hold?.settle(0)
        settled = true
        if (response.status === 429 || response.status === 529 || provider === 429 || provider === 529) throw new RateLimited(provider ?? response.status, typeof said.retry_after_s === 'number' ? said.retry_after_s * 1000 : null)
        // The provider turned the account or the model away: no company can be researched, and asking again changes nothing.
        if ([401, 403, 404].includes(response.status)) throw new ResearchModelUnavailable('research_model_refused_' + response.status)
        throw Object.assign(new Error(response.status === 400 ? 'model_request_refused' : 'model_request_failed'), { status: response.status, passing: response.status >= 500 })
      }
      const data = await response.json() as { response?: unknown; text?: unknown; model?: unknown; usage?: Record<string, unknown>; stop_reason?: unknown }
      const reply = data.response ?? data.text
      const raw = data.usage ?? {}, n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)
      const used = { input_tokens: n(raw.input_tokens), output_tokens: n(raw.output_tokens), cache_creation_input_tokens: n(raw.cache_creation_input_tokens), cache_read_input_tokens: n(raw.cache_read_input_tokens) }
      // Priced by the model that served it. A price that cannot be stated keeps the worst case and stops, as everywhere else.
      const cost = servedCostUsd(typeof data.model === 'string' ? data.model : null, used)
      await hold?.settle(cost)
      settled = true
      if (hold && cost === null) throw new Error('accounting_uncertain')
      const usage = { input_tokens: used.input_tokens ?? 0, output_tokens: used.output_tokens ?? 0, cache_read_tokens: used.cache_read_input_tokens ?? 0, cache_write_tokens: used.cache_creation_input_tokens ?? 0, usd: cost ?? 0 }
      deps.usage.requests++
      deps.usage.input_tokens += usage.input_tokens
      deps.usage.output_tokens += usage.output_tokens
      deps.usage.cache_read_tokens += usage.cache_read_tokens
      deps.usage.cache_write_tokens += usage.cache_write_tokens
      deps.usage.usd += usage.usd
      deps.meter?.(usage.usd, usage.input_tokens, usage.output_tokens)
      let value: unknown
      try { value = JSON.parse(typeof reply === 'string' ? reply : '') } catch {
        console.error(JSON.stringify({ type: 'company_agent_reply_unreadable', stop_reason: data.stop_reason ?? null, response_chars: typeof reply === 'string' ? reply.length : 0 }))
        throw new ModelReplyInvalid()
      }
      return { value, usage }
    } catch (error) {
      if (!settled) {
        // Sent and not answered: it may have been counted by the provider, so the worst case stays reserved.
        await hold?.settle(dispatched ? null : 0)
        if (dispatched && !opts.signal.aborted && !(error instanceof RateLimited)) throw Object.assign(new Error('model_request_failed', { cause: error }), { passing: true })
      }
      throw error
    }
  }

  return async (prompt, opts) => {
    for (let attempt = 0; ; attempt++) {
      try { return await deps.governor.run(() => once(prompt, opts), opts.signal) } catch (error) {
        // The service could not complete it for a passing reason (the provider erred, the connection dropped): asked again a few
        // times, a little later each time. Anything else is the caller's to deal with.
        if (opts.signal.aborted || !(error as { passing?: boolean })?.passing || attempt >= cfg.transientRetries) throw error
        await pause(Math.min(cfg.governor.backoffMaxMs, cfg.governor.backoffMs * 2 ** attempt), opts.signal)
      }
    }
  }
}
