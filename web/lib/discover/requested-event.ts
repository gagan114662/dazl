// #1592: whether a saved lead proves the company event its search asked for. A request that names a company event (funding, an opening, a
// launch, a contract ...) is not answered by a company that only fits: such a lead is kept, apart from the results, as "no event found".
// The request is read by the same compiler as the plan shown to the person; the lead by what its search stored. Nothing is inferred
// from a page's own dates, and nothing here names a company, place or trade.
import { compileTargeting, eventMatches, planConditions } from '../scan/targeting.ts'
import { isHiringTrigger } from '../scan/scoreboard.ts'
import { companyKey, hasPhrase } from '../scan/evidence.ts'
import { hotSignalKind } from '../search/hot-signals.ts'
import { hasDiscoveryEventDate } from './timing.ts'
import type { EventKind } from './agent.ts'

// events: the compiler's own event names, for finding a sentence. kinds: the stored types that answer the request (null: any).
// posting: the request is also answered by a job posting ("raised funding or are hiring").
interface Asked { funding: boolean; events: string[]; kinds: ReadonlySet<string> | null; posting: boolean }
const KIND_OF_EVENT: Record<string, EventKind> = { open: 'expansion', expand: 'expansion', relocate: 'expansion', launch: 'launch', contract: 'contract' }
// A launch in a new place and an opening are told apart by wording only, so either answers a request for the other.
const STORED: Record<string, string[]> = { funding: ['raised_funding'], expansion: ['expansion', 'product_launch'], launch: ['product_launch', 'expansion'], contract: ['customer_win'] }

// Read once per request text: a list of leads asks for the same few searches over and over.
const readRequests = new Map<string, Asked | null>()
function askedEvent(query: string | null | undefined): Asked | null {
  const text = (query ?? '').trim()
  if (!text) return null
  const known = readRequests.get(text)
  if (known !== undefined) return known
  const wanted = planConditions(compileTargeting(text).root).filter(c => !c.negated).map(c => c.cond)
  const events = wanted.flatMap(c => c.kind === 'event' && c.event ? [c.event] : [])
  const funding = wanted.some(c => c.kind === 'funding')
  const kinds = [...(funding ? ['funding'] : []), ...events.map(e => KIND_OF_EVENT[e] ?? 'other')]
  const asked = kinds.length === 0 ? null : { funding, events, posting: wanted.some(c => c.kind === 'hiring'),
    kinds: kinds.includes('other') || wanted.some(c => c.kind === 'hire_made') ? null : new Set(kinds.flatMap(k => STORED[k])) }
  if (readRequests.size >= 200) readRequests.clear()
  readRequests.set(text, asked)
  return asked
}

export interface RequestedEventLead {
  query?: string | null; source_kind?: string | null
  signal?: string | null; signal_kind?: string | null; event_date?: string | null; event_date_proof?: string | null; timing_note?: string | null
}
/** The search asked for a company event and this lead has none with a day. Discovery leads only. What counts as a day is the rule every
 *  page already uses (timing.ts hasDiscoveryEventDate: never the day a search index gives). A dated lead with no stored type counts: leads
 *  saved before types were stored have none, and "some other event" has no type of its own. */
export function requestedEventMissing(l: RequestedEventLead): boolean {
  if (l.source_kind !== 'discover') return false
  const asked = askedEvent(l.query)
  if (!asked) return false
  if (!hasDiscoveryEventDate(l)) return true
  if (l.event_date_proof === 'ats_structured' || isHiringTrigger(l.signal, l.signal_kind)) return !asked.posting
  return !!l.signal_kind && !!asked.kinds && !asked.kinds.has(l.signal_kind)
}

/** The first sentence of a page that names this company and reads like the event the request asks for. It only says where to look: the
 *  usual checks still decide what the page proves. */
export function requestedEventSentence(query: string | null | undefined, company: string, text: string): string | null {
  const asked = askedEvent(query), key = companyKey(company)
  if (!asked || !key) return null
  return text.split(/(?<=[.!?])\s+|\n+/u).map(s => s.trim()).find(s => s.length <= 600 && hasPhrase(companyKey(s), key) &&
    ((asked.funding && hotSignalKind(s) === 'funding') || asked.events.some(e => eventMatches(e, undefined, s)))) ?? null
}
