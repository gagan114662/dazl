// #2609: the line every lead's panel leads with: what happened (the stored signal), when (or that no page dates it), the page that
// proves it, and the lead's score. Read from stored fields only. Nothing here decides whether a lead is kept, Ready or drafted.
import { profileFitScore } from '../discover/card.ts'
import { requestAsksForHiring } from '../discover/hiring-role-plan.ts'
import { signalLabel } from '../outreach/signal-label.ts'
import { hotSignalKind, HOT_SIGNAL_LABEL } from '../search/hot-signals.ts'
import { cardDate } from './lead-card.ts'
import { scoreLabel } from './leads-view.ts'
import { isHiringTrigger } from './scoreboard.ts'
import { atsPosting, onAtsBoard } from '../discover/ats-posting-url.ts'
import { isDiscoveryHiringLead } from './hiring-lead.ts'

type StoredRow = { connector?: string | null; kind?: string | null; value?: string | null; source_url?: string | null }
export interface WhyNowLead {
  signal: string; source_url: string; event_date: string | null; published_at?: string | null; timing_note?: string | null
  signal_kind?: string | null; event_date_proof?: string | null; day_verified?: boolean; window_missed?: boolean
  score: number; fit: number | null; intent?: number | null; source_kind?: string | null; qualification?: string | null
  enrichments?: ReadonlyArray<StoredRow> | null
}
export interface WhyNow {
  kind: string | null
  claim: string
  date: string
  proof: { url: string; host: string }
  score: string
  // What the search asked for that this lead's proof does not show, in the card's own words.
  missing: string[]
}

export const HIRING_UNPROVEN = 'You asked for companies that are hiring. No job posting is on file for this lead.'
const STORED_KIND_LABEL: Record<string, string> = { raised_funding: 'Funding', other_event: 'Company event' }

// The reason itself is a job posting: its proof page is one posting on a board whose record dazl reads (atsPosting), or its day was
// read from the posting's own board record (ats_structured). A careers page or a board's front page lists roles in general, so it is
// a hiring page (the label below) but not a posting. A posting on a board dazl does not read keeps the note.
type KindFields = Pick<WhyNowLead, 'signal' | 'source_url' | 'signal_kind' | 'event_date_proof'>
const reasonIsPosting = (l: KindFields): boolean => l.event_date_proof === 'ats_structured' || atsPosting(l.source_url) !== null
const hiringPage = (l: KindFields): boolean => reasonIsPosting(l) || isDiscoveryHiringLead({ signal: '', evidence_url: l.source_url })

// A stored row is one posting when its page is that posting. The writers store each row about a whole board (an open-role count,
// a listing audit title) at the board's front page, or at the one posting when the board lists one role. On a job board, only an
// address atsPosting names is one posting. Off the boards, the row's page is the company's own vacancy page: the careers-page check
// stores the https vacancy it verified, and Greenhouse may give the company's careers page (?gh_jid=) as a posting's address. A
// board may give an address that is not https or no address at all: neither is a posting page to show. "Unconfirmed: " marks a board
// nobody tied to this company.
const postingRow = (e: StoredRow): boolean => {
  if ((e.kind !== 'hiring' && e.kind !== 'hiring-role') || (e.value ?? '').startsWith('Unconfirmed: ')) return false
  const url = e.source_url ?? ''
  let https = false
  try { https = new URL(url).protocol === 'https:' } catch { /* not an address */ }
  return https && (atsPosting(url) !== null || !onAtsBoard(url))
}

// Hiring wording ("we're hiring", a grade of hiring) is never a posting: only a posting in the lead's records lifts the note.
const holdsPosting = (l: WhyNowLead): boolean => reasonIsPosting(l) || (l.enrichments ?? []).some(postingRow)

// #1040: also Home's "Results by signal" row for the lead (lib/outreach/home-results.ts), so the table and the panel name one kind.
export function whyNowKind(l: KindFields): string | null {
  // open_role_language is the grader's reading of a job post's wording (lib/scan/score.ts), so it names hiring.
  if (isHiringTrigger(l.signal, l.signal_kind) || l.signal_kind === 'open_role_language') return HOT_SIGNAL_LABEL.hiring
  if (l.signal_kind) return STORED_KIND_LABEL[l.signal_kind] ?? signalLabel(l.signal_kind)
  if (hiringPage(l)) return HOT_SIGNAL_LABEL.hiring
  const hot = hotSignalKind(l.signal)
  if (hot !== 'hiring') return hot ? HOT_SIGNAL_LABEL[hot] : null
  // The search's word list reads "not hiring" and "hiring is on hold" as hiring; isHiringTrigger above already turned those down.
  // The list also reads "recruiting" as hiring, which isHiringTrigger takes only as "is recruiting": read as "hiring", the same
  // negation and freeze rules decide ("not recruiting", "a recruiting freeze").
  return isHiringTrigger(l.signal.replace(/\brecruiting\b/gi, 'hiring')) ? HOT_SIGNAL_LABEL.hiring : null
}

// The qualify step's grade out of 100 when the company was graded from its own pages; else the stored grade in the list's own words
// (scoreLabel). Two scales are never folded into one number.
function scoreOf(l: WhyNowLead): string {
  const graded = profileFitScore(l)
  if (graded !== null) return `Match score ${graded}/100`
  const label = scoreLabel(l.score, l.fit, l.intent, l.source_kind)
  return label.charAt(0).toUpperCase() + label.slice(1)
}

// Whether the search planner read its request as asking for an open role, in any language (lib/discover/request-reading.ts), for the
// search's current attempt, as its status gives it: the reading kept beside the search's progress from the moment it planned
// (request_reading), else the one in that attempt's run report (a search that planned before the reading was kept there). null when
// neither holds a reading (a search from before the planner gave one, a plan without it), and then the grammar reads the request.
export function plannerReadHiring(status: { attempts?: unknown; run_report?: unknown; request_reading?: unknown } | null | undefined): boolean | null {
  const kept = status?.request_reading as { attempt?: unknown; hiring?: unknown } | null | undefined
  if (kept && kept.attempt === status?.attempts && typeof kept.hiring === 'boolean') return kept.hiring
  const reports = Array.isArray(status?.run_report) ? status.run_report as unknown[] : []
  const report = reports.at(-1) as { attempt?: unknown; discover?: { reading?: { hiring?: unknown } | null } | null } | undefined
  if (!report || report.attempt !== status?.attempts) return null
  const hiring = report.discover?.reading?.hiring
  return typeof hiring === 'boolean' ? hiring : null
}

// query: the search's own request, when the page has it. readHiring: the planner's reading of it (plannerReadHiring), which decides
// over the grammar's English reading when there is one, as it does for the search itself (lib/search/hermes-search.ts).
export function whyNow(l: WhyNowLead, query?: string | null, readHiring?: boolean | null): WhyNow {
  let host = l.source_url
  try { host = new URL(l.source_url).hostname.replace(/^www\./, '') } catch { /* keep the raw value */ }
  const kind = whyNowKind(l)
  return {
    kind,
    claim: l.signal.replace(/\s+/g, ' ').trim(),
    date: cardDate(l.event_date, l.published_at, { dayVerified: l.day_verified === true, windowMissed: l.window_missed === true, timingNote: l.timing_note }),
    proof: { url: l.source_url, host },
    score: scoreOf(l),
    missing: (readHiring ?? requestAsksForHiring(query)) && !holdsPosting(l) ? [HIRING_UNPROVEN] : [],
  }
}
