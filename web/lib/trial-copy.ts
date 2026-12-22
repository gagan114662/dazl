// The free-trial lines (#410, #1704): what the account's free searches can do now and why, from GET /api/usage's trial block
// ({ funded, remaining, cap, blocked }). Every page that shows the allowance (Settings > Plan, Home, Plays, the first-run
// screens, sign-up and sign-in) takes its count, noun and rule from here, so no two pages can disagree. Availability and usage are kept apart: a trial that is not set up on this
// deployment, a network or daily limit, an eligibility rule or a missing reason is never described as searches the account
// has used, and an unavailable trial claims nothing about past use either.
// Pure and client-safe. Nothing here reveals the operator key, budgets or caps beyond the account's own search count. The
// numbers always come in from the caller (the API's cap, or the server constants on the sign-up and sign-in pages): this
// module is imported by the browser, so it cannot import the server-side trial module, and it never writes a number itself.
import type { TrialRefusal } from './billing/trial-budget.ts'
import { linkGoogleHref } from './google-link.ts'
import { NO_PLAN_YET } from './plan-interest-copy.ts'

// used / exempt: the account's real count and the operator's acceptance-account switch (#1579), when the caller has them.
export interface TrialBlock { funded: boolean; remaining: number; cap: number; blocked?: string | null; used?: number; exempt?: boolean }
export type TrialCopyState = 'available' | 'unavailable' | 'exhausted' | 'throttled' | 'ineligible'
export interface TrialCopy { state: TrialCopyState; text: string; next: { label: string; href: string } }

// The one noun for the allowance on every page.
export const freeSearches = (n: number) => `${n} free search${n === 1 ? '' : 'es'}`
export const trialLeftText = (n: number) => `${freeSearches(n)} left`
export const FREE_SEARCHES_USED_UP = 'Your free searches are used up.'
// #1910: a free search that ended with no lead saved and was given back (once per account: lib/billing/trial-budget.ts). One sentence:
// no lead was saved (true also when companies were found and none was kept), it was not counted, what to change. Shown on the result screen only when the give-back is recorded.
export const EMPTY_SEARCH_NOT_COUNTED = 'This search saved no leads, so it was not counted as one of your free searches; try a wider area or a broader kind of company.'
// GetFoolish/dazl-qa#2: what a refused person can really do. No AI key can be saved (#1703), and a search runs only on the
// free searches or on a key saved earlier: the Pro plan lifts the monthly scan limit (lib/plans.ts) and funds nothing
// (app/api/scan/route.ts). So a refusal that waiting or linking Google cannot change says there is no other way yet, with
// the support address the product publishes on /contact (lib/site.ts SUPPORT_EMAIL; written out here because this module
// is imported by the browser, and pinned to it by test/refused-way-forward-qa2.test.ts). It never says "choose a plan".
// billing: the server's BILLING_AVAILABLE switch (lib/beta.ts), which the browser gets from GET /api/usage
// (billing_available). Off (the beta), no plan is on sale and the sentence says so. On, it says what Pro does not do, and
// the two lines Pro does change (the monthly limit, the Pro-only imports) point at the upgrade in Settings, which then works.
// Owner decision 2026-12-08 (GetFoolish/dazl-qa#2): no dead end at launch. While no plan can be bought the sentence is
// no longer "there is no other way": it says so and asks for the person's email (NO_PLAN_YET, lib/plan-interest-copy.ts),
// and every screen that shows it mounts the "Tell me when plans open" box under it (app/app/plan-interest-box.tsx,
// offersPlanInterest). With billing on nothing changes here: the plan link is the way forward and no box is shown.
export const noOtherWay = (billing = false) => billing
  ? 'There is no other way to run a search yet: the Pro plan lifts the monthly scan limit and does not add free searches. Questions: support@dazl.ai.'
  : `${NO_PLAN_YET} Questions: support@dazl.ai.`
export const quotaUsedUp = (billing = false) => `You have used this month's scans. The count starts again when next month begins${billing ? ', or upgrade to Pro in Settings' : ''}.`
export const proNote = (billing = false) => billing ? 'Upgrade in Settings.' : 'Pro is not on sale during the beta.'
// POST /api/scan's 402 trial_exhausted. Only the account's own count (reason account_cap) is final; an answer without that
// reason claims no more than that the searches are used up.
export const trialExhaustedCopy = (reason: unknown, billing = false) => reason === 'account_cap' ? `${FREE_SEARCHES_USED_UP} ${noOtherWay(billing)}` : FREE_SEARCHES_USED_UP
// The count every page shows while a free search can run, with what the account really used (GET /api/usage's used) when
// known. The QA acceptance account (#1579) has no count to run out of: it says so, with what it used, instead of a full
// allowance that never moves.
export function trialCountText(t: Pick<TrialBlock, 'remaining'> & Partial<Pick<TrialBlock, 'used' | 'exempt'>>): string {
  const used = typeof t.used === 'number' ? t.used : null
  if (t.exempt) return `QA account: unlimited free searches${used !== null ? ` (${used} used)` : ''}`
  return `${trialLeftText(t.remaining)}${used ? ` (${used} used)` : ''}`
}

// The way forward in each state, never the account's own key (BYOK is being removed, #1703). While there is no paid plan to
// move to, the plan is where the allowance is explained: the link opens Settings > Plan, which shows this same text, and a
// state nothing can change says so itself (noOtherWay) instead of leaving the person to look for a plan to buy.
const RUN = { label: 'Run a search', href: '/app/leads' }, PLAN = { label: 'See your plan', href: '/app/settings#plan' }
const LATER = { label: 'Try again later', href: '/app/leads' }, TOMORROW = { label: 'Try again tomorrow', href: '/app/leads' }

export function trialCopy(t: TrialBlock, billing = false): TrialCopy {
  const used = Math.max(0, t.cap - t.remaining)
  // The cap counts admitted attempts, not finished searches: a failed one is given back, one the person stopped is not (lib/billing/trial-budget.ts releasedBeforeCost).
  const usedText = `You have used ${used} of ${t.cap} free search attempts.`
  switch (t.blocked ?? null) {
    case null:
      if (t.funded && t.remaining > 0) return { state: 'available', text: `${trialCountText(t)}.`, next: RUN }
      // Not funded (or nothing left) with no reason given: say it cannot run, never that searches were used.
      return { state: 'unavailable', text: "Free searches can't run right now.", next: LATER }
    case 'not_configured':
      // No operator key on this deployment. The trial is simply not offered here; this reason is returned before the
      // account's trial history is read, so it says nothing about what this account has or has not used.
      return { state: 'unavailable', text: "Free searches aren't available here right now.", next: LATER }
    case 'account_cap':
    case 'attempts_cap':
      return { state: 'exhausted', text: `You have used all ${t.cap} free search attempts (a search that failed, or stopped at its spending limit before finding any company, does not count; one you stopped yourself does). ${noOtherWay(billing)}`, next: PLAN }
    case 'account_total_cap':
      // The money ceiling, not the attempt count: website reads on the trial (#409) draw on the same allowance, so this
      // can be reached with attempts left. The attempt count is stated as it is, never as "used up".
      return { state: 'exhausted', text: `Your free searches' spending allowance is used up (website reads on the free trial count toward it). ${usedText} ${noOtherWay(billing)}`, next: PLAN }
    case 'ip_throttle':
      return { state: 'throttled', text: `Too many free searches from your network today. Try again tomorrow. ${usedText}`, next: TOMORROW }
    case 'global_daily_cap': {
      const notice = TRIAL_REFUSAL_COPY.global_daily_cap.text
      return { state: 'throttled', text: t.exempt ? notice : `${notice} ${usedText}`, next: TOMORROW }
    }
    case 'released_attempts_cap':
      return { state: 'throttled', text: TRIAL_REFUSAL_COPY.released_attempts_cap.text, next: TOMORROW }
    case 'plan_month_cap':
      return { state: 'exhausted', text: TRIAL_REFUSAL_COPY.plan_month_cap.text, next: PLAN }  // the plan section shows the month's count; nothing more to buy
    case 'google_required':
      // A password account past its first free search (#1630) is told what it used, not that it never had one.
      if (t.used) return { state: 'ineligible', text: `You have used ${freeSearches(t.used)} on this account. More need Google sign-in: link Google to this account (no card).`, next: { label: 'Link Google', href: linkGoogleHref('/app/settings') } }
      return { state: 'ineligible', text: 'Free searches need Google sign-in on this account. Link Google to this account to use them (no card).', next: { label: 'Link Google', href: linkGoogleHref('/app/settings') } }
    case 'domain_used':
      return { state: 'ineligible', text: `Another account with your email domain already used the free searches. ${noOtherWay(billing)}`, next: PLAN }
    default:
      // A reason this screen does not know yet: say it cannot run now, never that searches were used.
      return { state: 'unavailable', text: "Free searches can't run right now.", next: LATER }
  }
}

export function unlimitedTrialDailyCap(t: TrialBlock): string | null {
  return t.exempt && t.blocked !== 'global_daily_cap'
    ? 'A shared daily limit still applies. It resets at midnight Toronto time.'
    : null
}

// #1704: the trial line every page shows (Settings > Plan, Plays).
export function trialSummary(t: TrialBlock, billing = false): { state: TrialCopyState; text: string } {
  const { state, text } = trialCopy(t, billing)
  return { state, text }
}

// #1704: the rule, said the same way on sign-up and sign-in. funded: a free search can be admitted on this deployment
// (trialFundable). emailPath: a password account can run its first search free here (the password switch is on and the
// address can be confirmed by mail). cap / emailCap: TRIAL_SCANS_PER_ACCOUNT and PASSWORD_TRIAL_SCANS, read by the page.
export interface TrialRule { funded: boolean; emailPath: boolean; cap: number; emailCap: number }
export function trialRuleLine(r: TrialRule): string {
  if (!r.funded) return ''
  const google = `With Google: up to ${freeSearches(r.cap)}.`
  return r.emailPath ? `${google} With email: ${freeSearches(r.emailCap)}.` : google
}

// #1095: what a refused free search says, for every refusal reason, and the way forward. Typed against
// TrialRefusal, and tested against its runtime list, so a new reason cannot ship without copy.
type Next = 'link_google' | 'tomorrow' | 'none'
export const TRIAL_REFUSAL_COPY: Record<TrialRefusal, { text: string; next: Next }> = {
  google_required: { text: 'Free searches need a Google account. Link Google to run this search free (no card).', next: 'link_google' },
  domain_used: { text: "Another account with your email domain already used the free searches.", next: 'none' },
  attempts_cap: { text: FREE_SEARCHES_USED_UP, next: 'none' },
  account_total_cap: { text: "Your free searches' spending allowance is used up.", next: 'none' },
  global_daily_cap: { text: "Today's free searches are fully booked. Try again tomorrow (it resets at midnight UTC).", next: 'tomorrow' },
  not_configured: { text: "Free searches aren't available right now.", next: 'none' },
  // A Pro account has run every search its plan includes this month (lib/billing/pro-allowance.ts); the count starts again on the 1st (UTC).
  plan_month_cap: { text: "You've used all the searches your Pro plan includes this month. They start again on the 1st (UTC).", next: 'none' },
  // GetFoolish/dazl-qa#48: several free searches in a row were refused before they ran (lib/billing/trial-budget.ts releasedInARowToday)
  released_attempts_cap: { text: 'Several searches in a row could not run today, so free searches are paused on this account until tomorrow. Nothing was used from your allowance. Try again tomorrow, or contact us if it keeps happening.', next: 'tomorrow' },
}
const UNKNOWN_REFUSAL = "Free searches can't run right now."
// GetFoolish/dazl-qa#2: the refusals nothing the person does can change. Each is followed by noOtherWay; a refusal that
// resets (a daily or network limit) or has a step (Link Google) never is.
const FINAL_REFUSALS: ReadonlySet<string> = new Set<TrialRefusal>(['domain_used', 'attempts_cap', 'account_total_cap'])
// The network's free searches for today (lib/scan/trial.ts ip_throttle), which POST /api/scan answers before admission.
// It resets tomorrow, so it says when to try again and nothing else.
const IP_THROTTLED = 'Too many free searches from your network today. Try again tomorrow.'
export type NoticeAction = { kind: 'link_google' | 'reauth'; label: string; href?: string }
export interface TrialNotice { text: string; actions: NoticeAction[] }
// here: the page to come back to after linking Google. account: GET /api/auth/email ({ verified, google }), or null
// while unknown. An unconfirmed account links directly: the link confirms the address (lib/auth-google.ts linkGoogle,
// #1095), so no confirmation mail is needed.
// account.fresh: signed in within the last hour (GET /api/auth/reauth); linking needs it, so a stale session confirms the
// password first instead of coming back from Google with reauth_required. null while still loading: no actions yet.
// ACCOUNT_LOAD_FAILED: the account could not be read (network, a 5xx, an expired session). That is never a dead end: Link
// Google is offered anyway, since the server decides the link and answers every case (signed_out, reauth_required,
// mismatch) with its own copy on the way back (#1095).
export const ACCOUNT_LOAD_FAILED = 'failed' as const
export type NoticeAccount = { verified: boolean; google: boolean; fresh: boolean; email?: string }
// The account from GET /api/auth/email and GET /api/auth/reauth bodies (null: that request failed). The email read is what
// matters: when it failed the result is ACCOUNT_LOAD_FAILED, never "still loading". An unreadable reauth reads as fresh
// (the server answers reauth_required on the way back if it is not).
export function noticeAccount(email: { verified?: unknown; google?: unknown; email?: unknown } | null, reauth: { fresh?: unknown } | null): NoticeAccount | typeof ACCOUNT_LOAD_FAILED {
  return email ? { verified: !!email.verified, google: !!email.google, fresh: reauth ? !!reauth.fresh : true, ...(typeof email.email === 'string' ? { email: email.email } : {}) } : ACCOUNT_LOAD_FAILED
}
export function trialRefusalNotice(reason: unknown, here: string, account: { verified: boolean; google: boolean; fresh?: boolean } | typeof ACCOUNT_LOAD_FAILED | null, billing = false): TrialNotice {
  const c = typeof reason === 'string' && Object.hasOwn(TRIAL_REFUSAL_COPY, reason) ? TRIAL_REFUSAL_COPY[reason as TrialRefusal] : null
  // Only Google can open more free searches; every other refusal is said in words with nothing to press.
  if (!c || c.next !== 'link_google') return { text: trialRefusedCopy(reason, billing), actions: [] }
  if (!account) return { text: c.text, actions: [] }
  if (account === ACCOUNT_LOAD_FAILED) return { text: c.text, actions: [{ kind: 'link_google', label: 'Link Google', href: linkGoogleHref(here) }] }
  // An unconfirmed account links directly: the Google link confirms the same address (#1095 decision, linkGoogle).
  if (account.fresh === false) {
    return { text: `${c.text} First confirm it is you: enter your password.`, actions: [{ kind: 'reauth', label: 'Confirm it is you' }] }
  }
  return { text: c.text, actions: [{ kind: 'link_google', label: 'Link Google', href: linkGoogleHref(here) }] }
}

// The sign-up page's plan line (#1095, #1428, #1648): free beta, what a search is, and the free first search. Since #1630 a
// confirmed password account gets one free search without Google, so the line promises it to both paths; the rule line
// under the Google button (trialRuleLine) says how many. Shown only where a trial can really be admitted.
const BETA_LINE = 'dazl is free during the beta. A search is one run that looks for businesses that need what you sell.'
// emailPath (review of #1653): whether an email sign-up can really run that first search here. It cannot when the password
// first-search switch is off, or when this site cannot send the confirmation email (the account is then never confirmed and
// the search answers google_required). Then the line promises the free search with Google only.
export function signUpPlanLine(trialFunded: boolean, emailPath = true): string {
  return trialFunded
    ? emailPath
      ? `${BETA_LINE} Your first search is free, whether you sign up with Google or with email. No card needed.`
      : `${BETA_LINE} Your first search is free when you sign up with Google. No card needed.`
    : `${BETA_LINE} Free searches aren't available on this site right now.`
}

// What POST /api/scan's 402 trial_unavailable (with its admission reason) says on the Leads page, in plain words: never the
// raw error id. The same sentence as the refusal notice, so the Leads page and Home never word one refusal two ways.
// POST /api/scan's no_api_key: no key can be saved (#1703), so none is asked for; the person is told plainly and nothing is hidden.
export const NO_KEY_SCAN_REFUSED = 'Could not start the scan right now. Try again later.'
export function trialRefusedCopy(reason: unknown, billing = false): string {
  if (reason === 'ip_throttle') return IP_THROTTLED
  if (typeof reason !== 'string' || !Object.hasOwn(TRIAL_REFUSAL_COPY, reason)) return UNKNOWN_REFUSAL
  const text = TRIAL_REFUSAL_COPY[reason as TrialRefusal].text
  return FINAL_REFUSALS.has(reason) ? `${text} ${noOtherWay(billing)}` : text
}
