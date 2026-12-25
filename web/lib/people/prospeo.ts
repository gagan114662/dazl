// Prospeo's person lookup (https://prospeo.io/api-docs/enrich-person): one named person at one company website -> their work email.
// Only an address Prospeo itself reports as VERIFIED and revealed is returned. Prospeo charges 1 credit for an email it finds, nothing
// for no match, and nothing for the same person again within 90 days (free_enrichment). No key, name or address is ever logged.
import { SpendRefused } from '../llm/spend-guard.ts'
import { reserveScanSpend, unitCostUsd } from '../scan/spend-cap.ts'

export type ProspeoStop = 'auth' | 'no_credits' | 'rate_limited' | 'spend_refused'
export type ProspeoResult =
  | { status: 'found'; email: string; charged: boolean }
  | { status: 'none' }
  | { status: 'someone_else'; charged: boolean }
  | { status: 'stop'; why: ProspeoStop }     // no later lookup of this pass can succeed either; Prospeo answered and charged nothing
  | { status: 'uncertain' }                  // no readable answer: the call may have been charged

const URL_ENRICH = 'https://api.prospeo.io/enrich-person'
const TIMEOUT_MS = 15_000, RETRY_MAX_MS = 5_000

// The same last name, and first names that agree as far as the shorter goes (Dan / Daniel, D. / Dana).
const words = (name: string) => name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/^dr\.?\s+/, '').split(/[^\p{L}'-]+/u).filter(Boolean)
function samePerson(a: string, b: string): boolean {
  const x = words(a), y = words(b)
  return x.length > 1 && y.length > 1 && x.at(-1) === y.at(-1) && (x[0].startsWith(y[0]) || y[0].startsWith(x[0]))
}

// Reserved on the search's own spend cap first (lib/scan/spend-cap.ts): a refusal sends nothing.
// A rate limit is waited out once (Retry-After, at most 5 s), then it stops the pass.
export async function prospeoWorkEmail(who: { name: string; website: string }, key: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal, retried = false): Promise<ProspeoResult> {
  let hold: Awaited<ReturnType<typeof reserveScanSpend>>
  try { hold = await reserveScanSpend('prospeo.person', () => unitCostUsd('prospeo.person', 1)) } catch (e) {
    if (e instanceof SpendRefused) return { status: 'stop', why: 'spend_refused' }
    throw e
  }
  const answer = await send(who, key, fetchImpl, signal)
  if (answer.status === 'uncertain') hold?.uncertain()
  else await hold?.settle('charged' in answer && answer.charged ? hold.usd : 0)
  if (answer.status !== 'limited') return answer
  if (retried || !(answer.wait >= 0 && answer.wait <= RETRY_MAX_MS)) return { status: 'stop', why: 'rate_limited' }
  await new Promise(done => setTimeout(done, answer.wait))
  return signal?.aborted ? { status: 'stop', why: 'rate_limited' } : prospeoWorkEmail(who, key, fetchImpl, signal, true)
}

async function send(who: { name: string; website: string }, key: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<ProspeoResult | { status: 'limited'; wait: number }> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  let status: number, body: Record<string, unknown>
  try {
    const res = await fetchImpl(URL_ENRICH, {
      method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'X-KEY': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ only_verified_email: true, enrich_mobile: false, data: { full_name: who.name, company_website: who.website } }),
    })
    status = res.status
    // checked before the body: a rate limit or a refused key need not answer in JSON
    if (status === 429) return { status: 'limited', wait: Number(res.headers.get('retry-after') ?? 1) * 1000 }
    if (status === 401 || status === 403) return { status: 'stop', why: 'auth' }
    const parsed: unknown = await res.json()
    if (!parsed || typeof parsed !== 'object') return { status: 'uncertain' }
    body = parsed as Record<string, unknown>
  } catch { return { status: 'uncertain' } }
  const code = typeof body.error_code === 'string' ? body.error_code : ''
  if (code === 'NO_MATCH' || code === 'INVALID_DATAPOINTS') return { status: 'none' }
  if (code === 'INVALID_API_KEY') return { status: 'stop', why: 'auth' }
  if (code === 'INSUFFICIENT_CREDITS') return { status: 'stop', why: 'no_credits' }
  if (status !== 200 || body.error !== false) return { status: 'uncertain' }
  // An answer that is not the documented shape is not a miss: something changed, and the call may have been charged.
  if (!body.person || typeof body.person !== 'object') return { status: 'uncertain' }
  const person = body.person as { full_name?: unknown; email?: { status?: unknown; revealed?: unknown; email?: unknown } | null } | null
  const email = person?.email
  if (email?.status !== 'VERIFIED' || email.revealed !== true || typeof email.email !== 'string') return { status: 'none' }
  const charged = body.free_enrichment !== true
  // A match on someone else (David Ruiz for Dana Ruiz) is a paid answer about the wrong person, whatever the address looks like.
  if (typeof person?.full_name === 'string' && !samePerson(person.full_name, who.name)) return { status: 'someone_else', charged }
  return { status: 'found', email: email.email.trim().toLowerCase(), charged }
}
