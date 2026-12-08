// GetFoolish/dazl-qa#2, owner decision 2026-12-08: "No dead end at launch. Give refused users a 'Tell me when plans
// open' box that saves their email." The words of that box, which refusals offer it, and the state the page's own
// usage read carries (GET /api/usage: plan_interest, plan_interest_email). Pure and client-safe: the pages, the box
// (app/app/plan-interest-box.tsx), the refusal copy (lib/trial-copy.ts) and the route (app/api/plan-interest) read one
// rule. Pressing the button saves one row (lib/plan-interest.ts); no email is sent by it.
export const PLAN_INTEREST_HEADING = 'Tell me when plans open'
export const PLAN_INTEREST_BUTTON = 'Email me when plans open'
// The confirmed state's way out: deletes the sign-up (DELETE /api/plan-interest), so "nothing else" can be held to.
export const PLAN_INTEREST_WITHDRAW = "Don't email me"
// What a press that did not work says, by the answer's HTTP status (POST and DELETE /api/plan-interest): each says
// what is true for it. 0: no answer at all.
export function planInterestFailure(status: number): string {
  if (status === 401) return 'You are signed out. Sign in again, then press this.'
  if (status === 409) return 'Paid plans are open now, so there is nothing to wait for: see your plan in Settings.'
  if (status === 429) return 'Too many tries. Wait a moment, then try again.'
  return 'Could not save that. Try again.'
}
// What happens, in one line. email: the signed-in account's address; unknown while the usage read has not answered.
export const planInterestLine = (email?: string | null) => `We will email ${email || "your account's address"} once when paid plans open. Nothing else.`
export const planInterestConfirmed = (email: string) => `We will email you at ${email} when plans open.`
// What a refusal nothing can change says while no plan can be bought (lib/trial-copy.ts noOtherWay), in place of
// "There is no other way to run a search yet". Every message that carries it is followed by the box.
export const NO_PLAN_YET = 'No paid plan can be bought yet: leave your email and we will tell you when one can.'
// Whether a shown refusal offers the box: it carries the sentence above and no plan can be bought (billing: GET
// /api/usage's billing_available). With billing available the box is never shown: the plan link is the way forward.
export const offersPlanInterest = (text: string, billing: boolean): boolean => !billing && text.includes(NO_PLAN_YET)

// The refusal that led to the press, stored with the row. A fixed list: anything else the browser sends is 'other'.
export const PLAN_INTEREST_REASONS = ['account_cap', 'attempts_cap', 'account_total_cap', 'domain_used', 'trial_used'] as const
export type PlanInterestReason = typeof PLAN_INTEREST_REASONS[number] | 'other'
export const planInterestReason = (r: unknown): PlanInterestReason =>
  typeof r === 'string' && (PLAN_INTEREST_REASONS as readonly string[]).includes(r) ? r as PlanInterestReason : 'other'

// registered: this account already pressed the button. email: the account's own current address, which is the one
// that will be mailed and the one the box names before and after the press.
export interface PlanInterestState { registered: boolean; email: string }
export function planInterestState(usage: unknown): PlanInterestState | null {
  const u = usage && typeof usage === 'object' ? usage as { plan_interest?: unknown; plan_interest_email?: unknown } : null
  return u && typeof u.plan_interest === 'boolean' && typeof u.plan_interest_email === 'string' ? { registered: u.plan_interest, email: u.plan_interest_email } : null
}
