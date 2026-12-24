// #2609: the line every lead's panel leads with: what happened (the stored signal), when (or that no page dates it), the page that
// proves it, and the lead's score. Read from stored fields only. Nothing here decides whether a lead is kept, Ready or drafted.
import { profileFitScore } from '../discover/card.ts'
import { requestAsksForHiring } from '../discover/hiring-role-plan.ts'
import { signalLabel } from '../outreach/signal-label.ts'
import { hotSignalKind, HOT_SIGNAL_LABEL } from '../search/hot-signals.ts'
import { cardDate } from './lead-card.ts'
import { scoreLabel } from './leads-view.ts'
import { isHiringTrigger } from './scoreboard.ts'

export interface WhyNowLead {
  signal: string; source_url: string; event_date: string | null; published_at?: string | null
  signal_kind?: string | null; event_date_proof?: string | null; day_verified?: boolean; window_missed?: boolean
  score: number; fit: number | null; intent?: number | null; source_kind?: string | null; qualification?: string | null
  enrichments?: ReadonlyArray<{ connector?: string | null; kind?: string | null; value?: string | null }> | null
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

export const HIRING_UNPROVEN = 'You asked for companies that are hiring. The reason shown here is not a job posting.'
const STORED_KIND_LABEL: Record<string, string> = { raised_funding: 'Funding', other_event: 'Company event' }

function kindOf(l: WhyNowLead): string | null {
  // open_role_language is read from a job post (lib/scan/score.ts), so it is a posting too.
  if (isHiringTrigger(l.signal, l.signal_kind) || l.signal_kind === 'open_role_language') return HOT_SIGNAL_LABEL.hiring
  if (l.signal_kind) return STORED_KIND_LABEL[l.signal_kind] ?? signalLabel(l.signal_kind)
  const hot = hotSignalKind(l.signal)
  return hot ? HOT_SIGNAL_LABEL[hot] : null
}

// The qualify step's grade out of 100 when the company was graded from its own pages; else the stored grade in the list's own words
// (scoreLabel). Two scales are never folded into one number.
function scoreOf(l: WhyNowLead): string {
  const graded = profileFitScore(l)
  if (graded !== null) return `Match score ${graded}/100`
  const label = scoreLabel(l.score, l.fit, l.intent, l.source_kind)
  return label.charAt(0).toUpperCase() + label.slice(1)
}

// query: the search's own request, when the page has it.
export function whyNow(l: WhyNowLead, query?: string | null): WhyNow {
  let host = l.source_url
  try { host = new URL(l.source_url).hostname.replace(/^www\./, '') } catch { /* keep the raw value */ }
  const kind = kindOf(l)
  return {
    kind,
    claim: l.signal.replace(/\s+/g, ' ').trim(),
    date: cardDate(l.event_date, l.published_at, { dayVerified: l.day_verified === true, windowMissed: l.window_missed === true }),
    proof: { url: l.source_url, host },
    score: scoreOf(l),
    missing: requestAsksForHiring(query) && kind !== HOT_SIGNAL_LABEL.hiring ? [HIRING_UNPROVEN] : [],
  }
}
