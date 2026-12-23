// The confirm action on a "Needs your review" card, worded for what confirming actually does for THIS lead (the
// server rules in lib/scan/review-confirm.ts and lib/outreach/currentness.ts): confirming records that the user checked
// the source and makes the lead draft-eligible as "confirmed by you" - except that a time-window hold survives it.
// Under a window only a valid, non-future event date inside it is actionable (windowStatus, lib/scan/window.ts), so:
//   - no valid date (missing, invalid or in the future): research only, and no window ever changes that;
//   - a valid date older than the window: research only for THIS lead; only a NEW scan with a wider window can find it
//     as current (window-notice.ts: "that search uses your usual search budget");
//   - held but the date facts are not known here: safe common wording, no claimed cure.
// A hold no check can change (someone else's customer, a different place, a closed opening - uncheckableCause in lib/lead-state.ts) is research only too, the same
// classification the home journey shows (#352): confirming keeps it for reading and the draft gate keeps it out of drafting. So is a REQUIRED check that could
// not run (sales_hiring_check_failed): requiredGateHeld (lib/scan/held-state.ts) holds it whatever the user confirms, until the check runs again and passes.
// Pure and client-safe.
import { eventDateForWindow } from '../discover/timing.ts'
import { windowStatus } from './window.ts'
import { uncheckableCause, CAUSE_TEXT, REQUIRED_GATE_REASONS } from '../lead-state.ts'

const DATE = new Set(['event_timing_unconfirmed', 'event_date_bad_date', 'event_date_stale', 'event_date_future_date'])

export interface ReviewAction { label: string; hint: string }
export interface ReviewLead { source_kind?: string | null; timing_note?: string | null; review_reason?: string | null; window_held?: boolean; gate_held?: boolean; event_date?: string | null }

type Held = 'no_date' | 'older' | 'unknown'
function heldKind(l: ReviewLead, now: Date): Held | null {
  const r = l.review_reason ?? ''
  if (r === 'outside_window_undated') return 'no_date'
  const held = !!l.window_held || r === 'outside_window'
  if (!held) return null
  if (l.event_date === undefined) return r === 'outside_window' ? 'older' : 'unknown' // date not supplied: trust the reason only
  // The same date test the window gate uses: missing, invalid or future is never inside any window.
  const s = windowStatus(eventDateForWindow(l), 365, now)
  return s === 'undated' || s === 'invalid' || s === 'future' ? 'no_date' : 'older'
}

const RESEARCH = 'Moves it to your list as confirmed by you, as research only'

export function reviewAction(l: ReviewLead, now: Date = new Date()): ReviewAction {
  const kind = heldKind(l, now)
  // A REQUIRED check that has not passed is named first, whatever else holds the lead (#1062, Hermes-PC review): a wider-window
  // scan alone cannot release it, so the window is only ever mentioned alongside it, never as the way out.
  const failedRun = REQUIRED_GATE_REASONS.has(l.review_reason ?? '')   // the check could not run (its stored reason)
  if (failedRun || l.gate_held) {
    const gate = failedRun ? 'the required sales-hiring check could not run' : 'a required check (the sales-hiring proof) has not passed'
    const window = kind === 'no_date' ? ' It also has no valid event date, which a wider time window does not change.'
      : kind === 'older' ? ' Its event date is also older than the time window you asked for.'
      : kind === 'unknown' ? ' It is also outside the time window you asked for.' : ''
    const needs = kind === 'no_date' ? ' and a source with a valid event date' : kind === 'older' || kind === 'unknown' ? ' and a time window wide enough to include the event (it uses your usual scan budget)' : ''
    // no window hold but no usable date either: the rescan does not settle the date; its own check still applies afterwards
    const ds = windowStatus(l.event_date ?? null, 365, now)   // the window gate's own date rule (missing, impossible or future: no usable date)
    const dateLeft = !kind && (ds === 'undated' || ds === 'invalid' || ds === 'future') ? ' Its event date still has to be confirmed after that.' : ''
    return { label: 'Keep as research', hint: `${RESEARCH}: ${gate}, which checking the source cannot change, so it stays out of drafting.${window} Only running the scan again, with the check passing${needs}, can make it usable.${dateLeft}` }
  }
  if (kind === 'no_date') return { label: 'Keep as research', hint: `${RESEARCH}: it has no valid event date (missing, invalid or in the future), so it stays out of drafting. A wider time window does not change that.` }
  if (kind === 'older') return { label: 'Keep as research', hint: `${RESEARCH}: its event date is older than the time window you asked for, so it stays out of drafting. Confirming does not change that for this lead; only a new scan with a wider window can find it as current (it uses your usual scan budget).` }
  if (kind === 'unknown') return { label: 'Keep as research', hint: `${RESEARCH}: it is outside the time window you asked for, so it stays out of drafting.` }
  const cause = uncheckableCause(l.review_reason)
  if (cause) return { label: 'Keep as research', hint: `${RESEARCH}: ${CAUSE_TEXT[cause]}, which checking the source cannot change, so it stays out of drafting.` }
  // #390: a first-party signal has no third-party source to check (it is the tenant's own signed, consented event) and
  // no stored contact (the submitter's email is never kept). Confirming keeps it in the list; it does not identify a
  // person and promises no draft.
  if (l.review_reason === 'first_party_signal') return {
    label: 'Keep this signal',
    hint: 'Keeps it in your list as confirmed by you. It came from your own site or form (signed, consent recorded); an account-level visit does not identify a person, and no contact is stored with it, so this signal alone cannot be drafted.',
  }
  if (DATE.has(l.review_reason ?? '')) return {
    label: 'I checked the date - use it',
    hint: 'Confirm only after checking the event date yourself. Dazl could not verify the date or current need. You can draft a message if the other checks pass.',
  }
  return {
    label: 'I checked the source - use it',
    hint: 'Confirm only after checking the source yourself. You can draft a message if the other checks pass.',
  }
}

export function sourceReadStatus(status: string): string {
  switch (status) {
    case 'fetched': return 'Page read'
    case 'blocked': return 'The site blocked access'
    case 'not_found': return 'Page not found'
    case 'js_required': return 'The page needs JavaScript to display its content'
    case 'refused': return 'The address was unsafe or unsupported'
    default: return 'Couldn’t read the page'
  }
}

// Translate the source intake route's known validation failures. Other
// responses (including an HTML sign-in page) are never shown as a saved lead.
export function sourceReviewProblem(status: number, error?: unknown): string {
  if (status === 401) return 'Sign in again to save this source.'
  if (status === 403) return 'Ask your workspace owner for access to save leads.'
  if (status === 429) return 'You’ve reached the hourly limit for source checks. Try again later.'
  if (status === 400) {
    if (typeof error === 'string') {
      if (error.startsWith('Check source_url') || error.startsWith('Use a public HTTPS')) return 'Enter a public HTTPS address without login details.'
      if (error.startsWith('Check event_date') || error.startsWith('Use a real YYYY-MM-DD')) return 'Enter a valid date in YYYY-MM-DD format or leave it blank.'
      if (error.startsWith('Check contact') || error.startsWith('Use an email address')) return 'Enter an email from the source or leave it blank.'
    }
    return 'Check the company, signal and exact quote. The quote must be 20 to 400 characters.'
  }
  return 'Couldn’t confirm the save. Check your recent searches before trying again.'
}
