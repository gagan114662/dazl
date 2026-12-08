// One yes/no question to Claude's small model about a claim's cited on-page proof.
import Anthropic from '@anthropic-ai/sdk'
import { classifyProviderFailure } from '../llm/provider-refusal.ts'
import type { AskSignal, SignalAnswer } from './check.ts'
import { retryingProviderFetch, type ProviderRetryOptions } from '../llm/provider-retry.ts'

export const ENTAIL_MODEL = process.env.DAZL_DISCOVER_ENRICH_MODEL?.trim() || 'claude-haiku-5-5'
const PRICE = { input: 0.1, output: 0.5 }   // US$ per million tokens, as the people pass prices the same model
const RULES = `You check evidence for a sales lead. You are given TEXT copied from one web page, a COMPANY and a CLAIM about that company.
Answer YES only when the TEXT itself states the event in the CLAIM: for example that the company is hiring that role, is opening that location, raised that round, or appointed that person.
Details the CLAIM adds that the TEXT lacks do not matter: a street address, a count, a salary, how long ago something was posted, where it was read.
Answer NO when the TEXT is only routine information (contact details, an address, opening hours, a description of the company, reviews) or is about something else, even if it shares words with the CLAIM.
`
const SYSTEM = `${RULES}Reply with one word: YES or NO.`
// GetFoolish/dazl-qa#15: when the request states conditions (lib/discover/conditions.ts), the SAME request also asks whether the TEXT
// shows each one. A request with no conditions is sent exactly as before, byte for byte. The second line is one letter per condition;
// anything else on it reads as "not shown" for every condition (conditionStates), so a muddled answer can never hold a lead.
const SYSTEM_WITH_CONDITIONS = `${RULES}You are also given numbered CONDITIONS that the buyer's request states about the company. Judge each one from the TEXT alone, never from the company's name or from what you know:
S when the TEXT shows the condition holds for the COMPANY.
C only when the TEXT plainly states a fact about the COMPANY that cannot be true together with the condition: it is in a different place, its size is outside the range, it is a different kind of organisation.
N when the TEXT does not say. When unsure, N.
A condition that lists alternatives ("or", "and" between places, sizes or kinds) holds when any one of them holds, and is contradicted only when the TEXT rules out every one.
Reply with two lines. Line 1: YES or NO. Line 2: one letter per condition, in order, separated by spaces, for example: S N C`
export type ConditionState = 'shown' | 'contradicted' | 'not_shown'
const STATE: Record<string, ConditionState> = { S: 'shown', C: 'contradicted', N: 'not_shown' }
// What follows the first word of the reply must be exactly one capital S, C or N per condition; otherwise nothing was said about any.
export function conditionStates(reply: string, count: number): ConditionState[] {
  const letters = reply.replace(/^\s*\S+/, '').replace(/\b\d+[.):]/g, ' ').trim().split(/[\s,;]+/).filter(Boolean)
  return letters.length === count && letters.every(l => Object.hasOwn(STATE, l)) ? letters.map(l => STATE[l]) : Array.from({ length: count }, () => 'not_shown')
}
export const saysYes = (text: string): boolean => /^\s*yes\b/i.test(text)
export interface SignalJudge { ask: AskSignal; usage: { requests: number; usd: number; accountingUncertain?: boolean } }
export function signalJudge(deps: { apiKey: string; fetch?: typeof fetch; signal?: AbortSignal; retry?: ProviderRetryOptions }): SignalJudge {
  const usage: SignalJudge['usage'] = { requests: 0, usd: 0 }
  // GetFoolish/dazl-qa#36: a rate-limit 429 the provider did not process is waited out and sent again (lib/llm/provider-retry.ts), within this
  // call's own 15 s limit, and never once the judge's accounting is uncertain.
  const client = new Anthropic({ apiKey: deps.apiKey, fetch: retryingProviderFetch(deps.fetch, { ...deps.retry, mayRetry: () => !usage.accountingUncertain && (deps.retry?.mayRetry?.() ?? true) }), maxRetries: 0, timeout: 15_000 })
  const ask: AskSignal = async (signal, company, statements, _page, conditions = []) => {
    if (statements.length === 0) return false
    if (usage.accountingUncertain) throw new Error('Evidence accounting is uncertain; no further request was sent')
    // thinking off: this model thinks by default, and thinking spent the whole answer budget, so no word came back and every lead read as NO
    // (staging, 2026-11-23: 'X is looking for SDRs' refused for the claim that X is looking for SDRs)
    usage.requests++
    try {
    if (ENTAIL_MODEL !== 'claude-haiku-5-5') throw new Error('Evidence judge requires the supported small-model cost policy')
    const res = await client.messages.create({ model: ENTAIL_MODEL, max_tokens: 8 + 4 * conditions.length, service_tier: 'standard_only', thinking: { type: 'disabled' }, system: conditions.length ? SYSTEM_WITH_CONDITIONS : SYSTEM,
      messages: [{ role: 'user', content: `COMPANY: ${company.slice(0, 150)}\nCLAIM: ${signal.slice(0, 600)}\n${conditions.length ? `CONDITIONS:\n${conditions.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n` : ''}TEXT:\n${statements.map(s => `- ${s}`).join('\n')}` }] }, { signal: deps.signal })
    if (res.model !== ENTAIL_MODEL || ![res.usage.input_tokens, res.usage.output_tokens]
      .every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) throw new Error('Evidence judge usage is unavailable')
    usage.usd = Math.round((usage.usd + ((res.usage.input_tokens ?? 0) * PRICE.input + (res.usage.output_tokens ?? 0) * PRICE.output) / 1e6) * 10000) / 10000
    if (res.stop_reason === 'refusal') return 'unavailable'
    const reply = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
    if (!conditions.length || !saysYes(reply)) return saysYes(reply)
    const states = conditionStates(reply, conditions.length)
    return { yes: true, contradicted: conditions.filter((_, i) => states[i] === 'contradicted'), unconfirmed: conditions.filter((_, i) => states[i] === 'not_shown') } satisfies SignalAnswer
    } catch (e) { if (classifyProviderFailure(e).ran !== 'no') usage.accountingUncertain = true; throw e }   // GetFoolish/dazl-qa#48: one request, refused before it ran: nothing unaccounted
  }
  return { ask, usage }
}


// The request has at most 2,400 source characters, a 600-character claim,
// a 150-character company, at most four 80-character conditions (GetFoolish/dazl-qa#15)
// and the fixed system prompt. Reserve conservatively for UTF-8 input and the answer
// of at most 24 tokens, at the supported model's rates: about 15,500 tokens at one per
// byte and four bytes a character is US$0.0016, so the conditions did not change what
// one judgement holds.
const JUDGE_RESERVE_USD = 0.002

export function meterSignalJudge(judge: SignalJudge, remaining: () => number, conditions: readonly string[] = []): SignalJudge {
  const cached = new Map<string, ReturnType<AskSignal>>()
  let reserved = 0
  const ask: AskSignal = (signal, company, statements, page) => {
    const key = JSON.stringify([page ?? statements, company, signal])
    const existing = cached.get(key)
    if (existing) return existing
    if (remaining() + 1e-9 < reserved + JUDGE_RESERVE_USD) return Promise.resolve('spend_cap')
    reserved += JUDGE_RESERVE_USD
    const result = Promise.resolve().then(() => judge.ask(signal, company, statements, page, conditions))
      .finally(() => { reserved -= JUDGE_RESERVE_USD })
    cached.set(key, result)
    return result
  }
  return { ask, usage: judge.usage }
}
