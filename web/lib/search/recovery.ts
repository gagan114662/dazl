import type { DiscoverCounts } from '../discover/card.ts'

// One final source batch, paid for out of the original query allowance. A search
// that fits in a single provider turn stays in one turn. No extra planning call.
export const queryKey = (q: string) => q.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu, ' ')
export function sourceRounds(queries: string[]) {
  const unique = new Map<string, string>()
  for (const q of queries) {
    const key = queryKey(q)
    if (key && !unique.has(key)) unique.set(key, q)
  }
  const all = [...unique.values()]
  const first = Math.max(3, Math.ceil(all.length / 3) * 3 - 3)
  return { initial: all.slice(0, first), reserve: all.slice(first) }
}

// The second round has its own time. The first round's clock is long over once
// its companies are researched. New pages are taken up for five minutes, which
// leaves five for the companies already accepted. A job with less time than
// that left keeps what it has. Two companies per missing Ready lead bounds the
// model calls, also for accounts whose searches have no dollar limit.
export const SECOND_ROUND_MS = 600_000
export const SECOND_ROUND_PAGES_MS = 300_000
export const secondRoundCompanies = (missing: number) => missing * 2

type Loss = 'extraction' | 'fit' | 'timing' | 'identity' | 'contact' | 'coverage'
export interface RecoveryReport {
  first_queries: number
  first_urls: number
  first_ready: number
  target: number
  reason: Loss
  second_queries: number
  new_urls: number
  outcome: 'target' | 'coverage_limit' | 'admission_limit' | 'time_limit' | 'source_unavailable' | 'budget_limit' | 'interrupted'
}

// Only the stored Leads verdict counts towards the target, read before the scan
// saves mail routing (lib/discover/card.ts discoverStateBeforeRouting). These other
// indicators choose an order for the remaining sources, never change a grade.
export function recoveryReason(stored: DiscoverCounts | null, seen: {
  proposals: number; accepted: number; datedNeeded: boolean
  confirmed: number; dated: number; named: number
}): Loss {
  if (!seen.proposals) return 'extraction'
  if (!seen.accepted) return 'fit'
  if (!seen.confirmed) return 'identity'
  if (seen.datedNeeded && !seen.dated) return 'timing'
  if (!seen.named) return 'identity'
  if (!stored?.ready || stored.no_contact > 0) return 'contact'
  return 'coverage'
}

export function prioritizeSources(options: string[], reason: Loss) {
  const preference = {
    extraction: /directory|list|members|site:/i,
    fit: /company|companies|association|members/i,
    timing: /careers|jobs|hiring|appointment|announc|news|after:/i,
    identity: /team|leadership|linkedin|founder|staff/i,
    contact: /contact|email|team|linkedin/i,
    coverage: /./,
  }[reason]
  return [...options].sort((a, b) => Number(preference.test(b)) - Number(preference.test(a)))
}
