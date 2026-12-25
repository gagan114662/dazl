// Prospeo's person lookup (https://prospeo.io/api-docs/enrich-person): one named person at one company website -> their work email.
// Only an address Prospeo itself reports as VERIFIED and revealed is returned. Prospeo charges 1 credit for an email it finds, nothing
// for no match, and nothing for the same person again within 90 days (free_enrichment). No key, name or address is ever logged.
export type ProspeoStop = 'auth' | 'no_credits' | 'rate_limited'
export type ProspeoResult =
  | { status: 'found'; email: string; charged: boolean }
  | { status: 'none' }
  | { status: 'stop'; why: ProspeoStop }     // no later lookup of this pass can succeed either; Prospeo answered and charged nothing
  | { status: 'uncertain' }                  // no readable answer: the call may have been charged

const URL_ENRICH = 'https://api.prospeo.io/enrich-person'
const TIMEOUT_MS = 15_000

export async function prospeoWorkEmail(who: { name: string; website: string }, key: string, fetchImpl: typeof fetch = fetch, signal?: AbortSignal): Promise<ProspeoResult> {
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
    if (status === 429) return { status: 'stop', why: 'rate_limited' }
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
  const email = (body.person as { email?: { status?: unknown; revealed?: unknown; email?: unknown } | null } | null)?.email
  if (email?.status !== 'VERIFIED' || email.revealed !== true || typeof email.email !== 'string') return { status: 'none' }
  return { status: 'found', email: email.email.trim().toLowerCase(), charged: body.free_enrichment !== true }
}
