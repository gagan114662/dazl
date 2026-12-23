import { failedNoCharge, usd } from '../scan/scan-outcome.ts'
import type { MonthSearch, SearchesThisMonth } from './searches-this-month.ts'

// #2340: the words of Settings > Plan's "What used your searches" (searches-this-month.ts holds the facts). Client-safe.
// An amount is the ledger's, rounded up (scan-outcome.ts usd), and is never called a bill or an invoice: for a Dazl-paid search
// the person paid nothing, and a provider bills its own account in its own way.

const STARTED: Record<MonthSearch['started'], string> = { you: 'Started by hand', recurring: 'Recurring search', import: 'Domain import' }
export const startedText = (s: MonthSearch) => STARTED[s.started]

export function resultText(s: Pick<MonthSearch, 'status' | 'error'>): string {
  if (s.status === 'done') return 'Finished'
  if (s.status === 'enriching') return 'Finishing'
  if (s.status === 'failed') return s.error === 'cancelled' ? 'Stopped by you' : 'Did not finish'
  return s.status === 'running' ? 'Running' : 'Waiting to start'
}

const KIND: Record<NonNullable<MonthSearch['draws_on']>, string> = {
  free: 'a free search', included: 'an included search', free_and_included: "a free search and one of this month's included searches",
}
// What the search did to the count it draws on. 'unknown' (a Dazl-paid search whose reservation cannot be found) says nothing.
export function searchUseText(s: Pick<MonthSearch, 'use' | 'draws_on'>): string | null {
  const kind = KIND[s.draws_on ?? 'free']
  switch (s.use) {
    case 'free_used': return `Used ${kind}`
    case 'free_given_back': return `Did not use ${s.draws_on === 'free_and_included' ? "a free search or one of this month's included searches" : kind}`
    case 'free_settling': return `Holds ${kind} until it settles`
    case 'counted': return "Counted in this month's searches"
    case 'not_counted': return "Not counted in this month's searches"
    case 'unknown': return null
  }
}

// The money line. A search that failed (not one the person stopped) is never charged by Dazl (#2124), so it shows no amount, in the
// search page's own words (scan-outcome.ts failedNoCharge: a provider may still bill a workspace's own connection); one not finished
// yet shows only its limit, since its cost is not known.
export function costText(s: MonthSearch): string | null {
  const limit = s.limit_usd !== null ? `${usd(s.limit_usd)} limit` : null
  if (s.status === 'failed' && s.error !== 'cancelled') return failedNoCharge({ id: s.id, status: s.status, error: s.error, funded_by: s.paid_by_dazl ? 'trial' : null })
  if (s.status !== 'done' && s.status !== 'failed') return limit ? `Can spend up to its ${limit}.` : null
  if (s.cost_usd === null) return 'Its cost could not be read.'
  const held = s.unsettled_steps > 0
    ? `, including ${s.unsettled_steps === 1 ? 'one paid step' : `${s.unsettled_steps} paid steps`} counted at the ${usd(s.unsettled_usd)} set aside because ${s.unsettled_steps === 1 ? 'it' : 'they'} never reported a cost`
    : ''
  return `Recorded cost ${usd(s.cost_usd)}${limit ? ` of a ${limit}` : ''}${held}${s.paid_by_dazl ? s.draws_on === 'included' ? '. Included in your plan' : '. Paid by dazl, not you' : ''}.`
}

const resetDate = (s: number) => new Date(s * 1000).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric' })

// When the count this workspace draws on starts again. Free searches are per account and never do.
export function resetText(m: Pick<SearchesThisMonth, 'allowance' | 'resets_at'>): string {
  if (m.allowance === 'included') return `Included searches start again on ${resetDate(m.resets_at)} (UTC).`
  if (m.allowance === 'own') return `This month's search count starts again on ${resetDate(m.resets_at)} (UTC).`
  return 'Free searches are per account and do not start again each month.'
}

// The month in one line: how many searches, how many a recurring search started, and what the finished ones recorded. With
// `more` the rows are only the newest page, so the counts and amounts are said to be of the searches shown, never the month's.
export function monthSummary(m: Pick<SearchesThisMonth, 'searches' | 'more'>): string {
  const n = m.searches.length
  if (n === 0) return 'No searches yet this month.'
  const recurring = m.searches.filter(s => s.started === 'recurring').length
  const priced = m.searches.filter(s => (s.status === 'done' || (s.status === 'failed' && s.error === 'cancelled')) && s.cost_usd !== null)
  const total = priced.reduce((sum, s) => sum + (s.cost_usd ?? 0), 0)
  const dazl = priced.filter(s => s.paid_by_dazl).reduce((sum, s) => sum + (s.cost_usd ?? 0), 0)
  const count = m.more
    ? `More than ${n} searches this month. The newest ${n} are shown${recurring ? `, ${recurring} of them started by a recurring search` : ''}.`
    : `${n} ${n === 1 ? 'search' : 'searches'} this month${recurring ? `, ${recurring} started by a recurring search` : ''}.`
  if (!priced.length) return count
  return `${count} Recorded cost of ${m.more ? 'the finished and stopped searches shown' : 'finished and stopped searches'}: ${usd(total)}${dazl > 0 ? `, of which dazl paid ${usd(dazl)}` : ''}.`
}
