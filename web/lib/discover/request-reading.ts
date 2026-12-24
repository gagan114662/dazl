// #2084, #2257: which kinds of buying signal a search request asks for. The kinds pick the rule sentences a search gives its research
// model (request-rules.ts) and whether a subscription search starts from the web or from the company list (lib/search/hermes-search.ts).
//
// Two readers give the same four answers. The grammar (targeting.ts, pain-post-plan.ts) reads English phrasings by rule. The search
// planner's model reads the request in any language (READING_RULE, asked inside the plan question, so no extra call is made), and a
// kind counts only when the model copies the request's own words that ask for it: a quote that is not in the request is dropped, so
// the model can never add a kind the request does not state. A plan without the reading (a gateway whose schema lacks signal_kinds,
// the no-plan fallback) keeps the grammar's reading. scripts/request-reading-compare.mts measures both on the saved requests.
import { beforeSkip } from '../scan/brief-parts.ts'
import { requestAsksForCompanyEvent } from './company-event-plan.ts'
import { requestAsksForHiring } from './hiring-role-plan.ts'
import { requestAsksForNewLeader } from './new-leader-plan.ts'
import { requestAsksForPainPosts } from './pain-post-plan.ts'

export const REQUEST_KINDS = ['hiring', 'new_leader', 'company_event', 'pain_post'] as const
export type RequestKind = (typeof REQUEST_KINDS)[number]
export interface RequestReading { hiring: boolean; new_leader: boolean; company_event: boolean; pain_post: boolean; path: 'model' | 'grammar' }

export function grammarReading(query: string | null | undefined, reviewedSignals?: readonly string[] | null): RequestReading {
  return {
    hiring: requestAsksForHiring(query, reviewedSignals),
    new_leader: requestAsksForNewLeader(query, reviewedSignals),
    company_event: requestAsksForCompanyEvent(query, reviewedSignals),
    pain_post: requestAsksForPainPosts(query, reviewedSignals),
    path: 'grammar',
  }
}

// The plan's signal_kinds field (ops/hermes_buyer_gateway.py buyer_company_plan) and how to fill it.
export const READING_RULE = `Also return signal_kinds: which kinds of buying signal the BRIEF (with REVIEWED SIGNALS TO LOOK FOR, when that line is given) asks the search to find, whatever its language. hiring: the organisation is advertising an open job or recruiting for a role. new_leader: a person is newly in a role there: appointed, promoted, newly hired, joined or started. company_event: something the organisation did or announced: a funding round, an expansion, a new location, office, branch, outlet, plant or facility, a launch, an acquisition or merger, a contract won, a move, a permit, a partnership or a rebrand. pain_post: public posts or questions in which people describe a problem, ask for help or a recommendation, or say what they need or are looking for. A kind counts only when the BRIEF asks the search to find it; it does not count when the BRIEF rules it out, denies it or says it has stopped (not hiring, a hiring freeze, excluding funded companies), and it counts when the BRIEF says it has resumed (a hiring freeze lifted). A kind the BRIEF only implies does not count. For each kind give the words of the BRIEF or of REVIEWED SIGNALS TO LOOK FOR that ask for it, copied exactly in their own language, or null.`

const fold = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase()

// The model's reading from a plan's signal_kinds, or null when the plan has none in the asked shape. brief is the request with its
// reviewed signals and exclusions (brief-parts.ts researchBrief); a quote counts only from the part before the exclusions.
export function modelReading(kinds: unknown, brief: string): RequestReading | null {
  if (!kinds || typeof kinds !== 'object' || Array.isArray(kinds)) return null
  const record = kinds as Record<string, unknown>
  if (!REQUEST_KINDS.every(kind => record[kind] === null || typeof record[kind] === 'string')) return null
  const said = fold(beforeSkip(brief))
  const stated = (quote: unknown) => {
    if (typeof quote !== 'string') return false
    const words = fold(quote)
    return words.length > 0 && said.includes(words)
  }
  return { hiring: stated(record.hiring), new_leader: stated(record.new_leader), company_event: stated(record.company_event), pain_post: stated(record.pain_post), path: 'model' }
}
