import { knownErrorCopy } from '../error-copy.ts'
import { WAITING_LIST_COPY } from './waiting-list-copy.ts'
import { offersPlanInterest } from '../plan-interest-copy.ts'
import { NO_KEY_SCAN_REFUSED, quotaUsedUp, trialExhaustedCopy } from '../trial-copy.ts'

// What POST /api/scan answered when it did not start a search, for the screen that asked (GetFoolish/dazl-qa#2: a
// refusal always says its reason and carries its control). A free-trial refusal goes to the refusal notice (Link
// Google, the password, or the plans box); every other one is its own sentence with one next step: the field to
// change, or the page where the conflict is fixed. A sentence that offers the plans box
// (lib/plan-interest-copy.ts offersPlanInterest) is followed by that box in place of a step. `reason` is the server's,
// stored with a "Tell me when plans open" sign-up made under it.
export type StartAction = { label: string; focus: 'offer' | 'query' } | { label: string; href: string }
export type StartRefusal = { notice: 'trial'; reason: unknown } | { notice: 'text'; text: string; reason: unknown; action: StartAction | null }

const CHANGE: StartAction = { label: 'Change the search', focus: 'query' }
const SELLS: StartAction = { label: 'Say what you sell', focus: 'offer' }
const PROFILE: StartAction = { label: 'Open your business profile', href: '/app/business' }
const SETTINGS: StartAction = { label: 'Open Settings', href: '/app/settings' }
const RUNNING: StartAction = { label: 'See the running search', href: '/app/leads' }
const NOTHING = 'Nothing was started or charged.'

// One row for each code the route can answer with (test/app-search-start-refusals-qa2.test.ts reads the route and fails
// on a code without a row). say: this screen's sentence, used when the server sent no sentence of its own (`message`).
type Row = { say: string; action: StartAction }
const ROWS: Record<string, Row> = {
  accounting_unsettled: { say: `The cost of an earlier search is still being recorded, so a new one cannot start yet. ${NOTHING} Wait a minute, then start it again.`, action: CHANGE },
  budget_unknown: { say: `The spend limit could not be read just now, so the search was not started. ${NOTHING} Wait a minute, then start it again.`, action: CHANGE },
  estimate_changed: { say: `The price estimate for this search changed before it started. ${NOTHING} Start it again to use the new estimate.`, action: CHANGE },
  holds_too_large: { say: `The business profile is too long to keep with the decisions still under review. ${NOTHING} Shorten the profile a little.`, action: PROFILE },
  profile_too_large: { say: `The business profile is too large to store whole. ${NOTHING} Shorten it, then search again.`, action: PROFILE },
  profile_lossy: { say: `Part of the business profile would be cut or ignored by this search. ${NOTHING} Fix the profile, then search again.`, action: PROFILE },
  invalid_budget: { say: `The spend limit was not accepted. ${NOTHING}`, action: SETTINGS },
  spend_config_invalid: { say: `The spend limit set for this workspace cannot be read. ${NOTHING}`, action: SETTINGS },
  model_unpriced: { say: `The AI model set for this workspace has no price, so the search was refused before it ran. ${NOTHING}`, action: SETTINGS },
  invalid_mode: { say: `This kind of search needs a sentence saying who you want to reach. ${NOTHING}`, action: CHANGE },
  unknown_mode: { say: `This kind of search is not one this site runs. ${NOTHING} Describe who you want to reach and start it from here.`, action: CHANGE },
  invalid_operation_key: { say: `The request could not be told apart from an earlier one. ${NOTHING} Start the search again from here.`, action: CHANGE },
  operation_key_conflict: { say: `This request was already used for a different search. ${NOTHING} Start the new search again from here.`, action: CHANGE },
  invalid_research_decisions: { say: `The saved research decisions for this business could not be read. ${NOTHING} Check them in the business profile.`, action: PROFILE },
  invalid_target_review: { say: `The target for this search has to be confirmed on its own. ${NOTHING} Describe who you want to reach and start again.`, action: CHANGE },
  target_review_conflict: { say: `This search asks for a target you dismissed earlier. ${NOTHING} Choose another target, or change the saved decision in the business profile.`, action: CHANGE },
  website_review_stale: { say: `The website review this search was based on is out of date. ${NOTHING} Describe who you want to reach and start again.`, action: CHANGE },
  website_review_unavailable: { say: `The website review could not be checked just now. ${NOTHING} Describe who you want to reach and start again.`, action: CHANGE },
  offer_conflict: { say: `This search needs to know what you sell, and what was sent does not settle it. ${NOTHING} Say what you sell in a few words.`, action: SELLS },
  offer_unreadable: { say: `What you sell could not be read from your account just now. ${NOTHING} Wait a minute, then start the search again.`, action: SELLS },
  waiting_list: { say: WAITING_LIST_COPY, action: { label: 'Open Leads', href: '/app/leads' } },
  workspace_changed: { say: `Your active workspace changed while you were preparing this search. ${NOTHING} Check the current workspace before starting again.`, action: { label: 'Review workspace', href: '/app/settings#team' } },
  scan_active: { say: 'A search is still running or finishing. Wait for it to end before starting another.', action: RUNNING },
  qa_isolation_unavailable: { say: `This kind of search cannot run on this site right now. ${NOTHING} Start an ordinary search from here.`, action: CHANGE },
  qa_local_busy: { say: `The worker for this kind of search is busy. ${NOTHING} Wait a minute, then start it again.`, action: CHANGE },
  qa_provider_disabled: { say: `This kind of search is not available for this workspace. ${NOTHING} Start an ordinary search from here.`, action: CHANGE },
  qa_search_requires_own_key: { say: `This kind of search needs the workspace's own AI key. ${NOTHING}`, action: SETTINGS },
  no_api_key: { say: NO_KEY_SCAN_REFUSED, action: CHANGE },
  over_budget: { say: `This search is estimated to cost more than the limit allows, so it was not started. ${NOTHING} Narrow who you want to reach.`, action: CHANGE },
  quota_exceeded: { say: '', action: SETTINGS },      // quotaUsedUp(billing)
  trial_exhausted: { say: '', action: SETTINGS },     // trialExhaustedCopy(reason, billing)
}
// Every code with a row, and the one the refusal notice shows.
export const STARTABLE_CODES: readonly string[] = [...Object.keys(ROWS), 'trial_unavailable']

const said = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : ''
export function startRefusal(status: number, body: unknown, billing: boolean): StartRefusal {
  const j = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const reason = j.reason ?? null
  if (j.error === 'trial_unavailable') return { notice: 'trial', reason }
  const code = typeof j.error === 'string' ? j.error : ''
  const row = Object.hasOwn(ROWS, code) ? ROWS[code] : null
  const text = code === 'trial_exhausted' ? trialExhaustedCopy(j.reason, billing)
    : code === 'quota_exceeded' ? quotaUsedUp(billing)
    : code === 'no_api_key' ? NO_KEY_SCAN_REFUSED
    : code === 'over_budget' ? [said(j.message), said(j.change)].filter(Boolean).join(' ') || ROWS.over_budget.say
    : (code === 'invalid_budget' || code === 'spend_config_invalid') && said(j.detail) ? `The spend limit was not accepted: ${said(j.detail).slice(0, 200)}`
    : row ? said(j.message) || row.say
    : knownErrorCopy(j.error)
      ?? (status === 429 ? 'Too many searches were started. Try again in a little while.'
        : code.includes(' ') ? code.slice(0, 300)      // a route's own sentence
        : 'The search did not start. Try again.')
  if (billing && code === 'trial_exhausted' && reason === 'account_cap') {
    return { notice: 'text', text, reason, action: { label: 'Contact support', href: '/contact' } }
  }
  // the plans box is the control of a sentence that offers it; every other sentence carries a step
  return { notice: 'text', text, reason, action: offersPlanInterest(text, billing) ? null : row?.action ?? CHANGE }
}
