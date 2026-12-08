import { knownErrorCopy } from '../error-copy.ts'
import { NO_KEY_SCAN_REFUSED, quotaUsedUp, trialExhaustedCopy } from '../trial-copy.ts'

// What POST /api/scan answered when it did not start a search, for the screen that asked (GetFoolish/dazl-qa#2: a
// refusal always says its reason and carries its control). A free-trial refusal goes to the refusal notice (Link
// Google, the password, or the plans box); every other one is its own sentence, which the plans box follows when the
// sentence offers it (lib/plan-interest-copy.ts offersPlanInterest). `reason` is the server's, stored with a
// "Tell me when plans open" sign-up made under it.
export type StartRefusal = { notice: 'trial'; reason: unknown } | { notice: 'text'; text: string; reason: unknown }
export function startRefusal(status: number, body: unknown, billing: boolean): StartRefusal {
  const j = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const reason = j.reason ?? null
  if (j.error === 'trial_unavailable') return { notice: 'trial', reason }
  const said = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : ''
  const text = knownErrorCopy(j.error)
    ?? (j.error === 'no_api_key' ? NO_KEY_SCAN_REFUSED
      : j.error === 'trial_exhausted' ? trialExhaustedCopy(j.reason, billing)
      : j.error === 'quota_exceeded' ? quotaUsedUp(billing)
      : j.error === 'over_budget' ? [said(j.message), said(j.change)].filter(Boolean).join(' ') || 'This search is estimated to cost more than the limit allows, so it was not started.'
      : status === 429 ? 'Too many searches were started. Try again in a little while.'
      : typeof j.error === 'string' && j.error.includes(' ') ? j.error.slice(0, 300)
      : 'The search did not start. Try again.')
  return { notice: 'text', text, reason }
}
