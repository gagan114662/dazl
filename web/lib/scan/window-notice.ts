// Owner direction (#204): when the user's own time window excluded results, say so and offer to change it explicitly -
// never relax it quietly. Pure, so the page and its tests use one rule.
// Counts come from the event dates themselves (windowStatus), not from review_reason: an ordinary source review clears
// review_reason but never the window hold (#198, outreach/currentness.ts), so a reviewed lead still counts here.
// Quarantined leads are left out: they are excluded for another reason. Nothing here starts a search: the action only
// fills the search form with the widened request (lib/search-draft.ts), and a search runs only when the user sends it
// from there (GetFoolish/dazl-qa#6: a search is started from that one form; Home's conversation box since #2552).
import { eventDateForWindow } from '../discover/timing.ts'
import { windowStatus, widenRequest } from './window.ts'

export interface NoticeLead { source_kind?: string | null; timing_note?: string | null; event_date: string | null; quarantined_at?: number | null }
export interface WindowWiden { request: string; days: number; label: string; note: string }
export interface WindowNotice { older: number; noDate: number; text: string; widen: WindowWiden | null }

// request: the search's own request text; without it no widened request can be written, so none is offered.
export function windowNotice(leads: NoticeLead[], windowDays: number | null | undefined, now: Date = new Date(), request?: string | null): WindowNotice | null {
  if (!windowDays) return null
  let older = 0; let noDate = 0
  for (const l of leads) {
    if (l.quarantined_at) continue
    const s = windowStatus(eventDateForWindow(l), windowDays, now)
    if (s === 'stale') older++
    else if (s !== 'inside') noDate++
  }
  if (older + noDate === 0) return null
  const parts: string[] = []
  if (older) parts.push(`${older} ${older === 1 ? 'result is' : 'results are'} older than your ${windowDays}-day window`)
  if (noDate) parts.push(`${noDate} ${noDate === 1 ? 'lead has' : 'leads have'} no usable date (missing, invalid or in the future)`)
  const text = `${parts.join(' and ')}. ${older + noDate === 1 ? 'It is' : 'They are'} kept as research only: not drafted or sent, even after you review the source.`
  // Only an older-than-window result can come back by widening; an undated one never will.
  const wider = older && request ? widenRequest(request, windowDays) : null
  return {
    older, noDate, text,
    widen: wider && {
      ...wider,
      label: `New search with a ${wider.days}-day window`,
      note: `Opens the search form with your request set to the last ${wider.days} days. Nothing runs until you send it, and that search uses your usual search budget.`,
    },
  }
}
