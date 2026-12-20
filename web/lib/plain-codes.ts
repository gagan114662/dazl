// #2256: the words a customer reads where the server stores a code. Screens used to print the code with its underscores
// removed ("held stop check unavailable"). Own keys only, and an unknown code gets a plain fallback, never its own name.
// Pure and dependency-free: client screens import it.
const REASON: Record<string, string> = {
  // why sending is paused or an email was held: what happened, then what to do
  paused_by_user: 'you paused it',
  bounces: 'several emails bounced; check the addresses before you resume',
  bounce_rate: 'too many emails bounced; check the addresses before you resume',
  uncertain_send: 'we could not confirm whether an email was sent; check your Sent folder, mark it sent or not sent on the Outreach page, then resume sending',
  send_uncertain: 'we could not confirm whether an email was sent; check your Sent folder, mark it sent or not sent on the Outreach page, then resume sending',
  send_outcome_unknown: 'we could not confirm whether an email was sent; check your Sent folder, mark it sent or not sent on the Outreach page, then resume sending',
  send_in_progress: 'this email is already being sent',
  already_uncertain: 'we could not confirm whether an email was sent; check your Sent folder, mark it sent or not sent on the Outreach page, then resume sending',
  launch_not_calibrated: 'automatic sending is not ready for your account; you can still send each email yourself',
  stop_check_unavailable: 'we could not check for replies and opt-outs, so nothing was sent; press Resume in Settings to try again',
  authority_unreadable: 'we could not check whether it was safe to send, so nothing was sent; if sending is paused, press Resume in Settings to try again',
  gmail_reconnect_needed: 'Gmail needs to be reconnected in Settings',
  gmail_not_connected: 'connect your mailbox in Settings',
  connection_replaced: 'your mailbox connection changed; check Settings',
  sender_changed: 'the mailbox you send from changed; check Settings',
  gmail_unavailable: 'Gmail could not be reached; try again later',
  gmail_rate_limited: 'Gmail is limiting how much you can send; try again later',
  gmail_rejected: 'Gmail refused the email',
  smtp_rejected: 'your mailbox refused the email',
  smtp_sign_in_failed: 'your mailbox refused the sign-in; check the app password in Settings',
  smtp_unavailable: 'your mailbox could not be reached; try again later',
  sender_identity_missing: 'add your sender name and mailing address on the Outreach page',
  reading_not_enabled: 'dazl cannot read replies in your mailbox',
  reply_sync_stale: 'dazl cannot check for replies right now; check your inbox before writing again',
  launch_spend_cap: 'the spending limit for drafting was reached',
  spend_check_unavailable: 'the spending limit could not be checked; try again later',
  spend_limit: 'the workspace spending limit was reached',
  model_unpriced: 'the cost of drafting could not be confirmed',
  autopilot_off: 'autopilot is off',
  consent_required: 'autopilot needs your consent again; turn it on again in Settings',
  paused: 'sending is paused; resume it when you are ready',
  daily_cap: "today's sending limit was reached",
  policy_changed: 'the sending rules changed; review the email before it goes out',
  launch_policy_changed: 'the sending rules changed; review the email before it goes out',
  policy_revoked: 'you turned off automatic sequences',
  // why an email, a follow-up or a sequence stopped or was skipped
  reply: 'they replied', existing_reply: 'they replied', replied: 'they replied', reply_received: 'they replied', replied_again: 'they replied again',
  positive: 'they replied', negative: 'they are not interested', opt_out: 'they opted out', unsubscribe: 'they opted out',
  review: 'this reply needs your review', uncertain: 'this reply needs your review',
  bounce: 'the email bounced', bounced: 'the email bounced', reopened: 'you restarted this conversation',
  suppressed: 'this address is on your do-not-contact list', user_stopped: 'stopped by you',
  evidence_withdrawn: 'lead confirmation withdrawn; confirm the lead again on the Leads page', lead_evidence_withdrawn: 'lead confirmation withdrawn; confirm the lead again on the Leads page',
  policy_stop: 'stopped by policy', converted: 'stopped by policy',
  claims_changed: 'the facts behind this email changed; review it on the Outreach page',
  offer_changed: 'what you sell changed; review the email on the Outreach page',
  changed_since_approval: 'the email changed after approval; approve it again',
  followups_need_google: 'Stopped when follow-ups could only be sent through Gmail',
  lead_quarantined: 'you rejected this lead; restore it on the Leads page to email them',
  domain_unconfirmed: 'the company website is not confirmed; confirm it on the Leads page',
  lead_currentness_unconfirmed: 'the event date is not confirmed; check the source on the Leads page',
  sales_hiring_check_failed: 'the sales job posting could not be checked; run the search again',
  lead_not_verified: 'the evidence is not confirmed; check the source on the Leads page',
  lead_ungraded: 'the fit check did not finish; run the search again',
  lead_excluded: 'this company is on your exclusion list', excluded: 'this company is on your exclusion list',
  lead_existing_customer: 'this company is on the customer list you gave dazl',
  not_in_audience: 'this lead does not match who you asked to reach',
  public_sector_non_buyer: 'this is a public-sector organization outside your intended buyers',
  no_email_contact: 'no work email was found; look for a contact on the Leads page',
  not_sales_contact: 'the published address is not for sales contact', personal_email: 'only a personal mailbox was found',
  undeliverable: 'this address cannot receive email', undeliverable_address: 'this address cannot receive email',
  likely_recipient_needs_click: 'the address is not confirmed; review the email and send it yourself',
  recipient_provenance_missing: 'we could not confirm where this address was published; choose another contact',
  recipient_cooldown: 'this person was emailed recently',
  recipient_contacted_since_approval: 'this person was emailed after you approved this',
  seller_context_required: 'add what you sell in Business', seller_offer_required: 'add what you sell in Business',
  offer_unreadable: 'what you sell could not be read; check Business', placeholder: 'the email still has a blank to fill in; edit it on the Outreach page',
  // a fit check that did not run or finish
  no_usable_key: 'fit checks are unavailable right now', no_evidence: 'there is no saved evidence to check',
  not_ready: 'the pages could not be prepared; look at them again first', request_context_mismatch: 'the saved request changed; look at the pages again first',
  claim_lost: 'another check is already running',
  no_approval: 'it needs your approval first', no_pages: 'none of the pages could be read', incomplete_context: 'the search text is too long to check',
  unpriced_model: 'the cost could not be confirmed', no_provider: 'fit checks are unavailable right now', over_estimate: 'the cost went above the amount you approved; look at the pages again first',
  model_mismatch: 'the fit check changed since you approved it; look at the pages again first', limits_mismatch: 'the fit check changed since you approved it; look at the pages again first',
  content_mismatch: 'the pages changed since you approved it; look at them again first',
  // why a repeating search is paused
  quota: "this month's searches are used up", quota_exceeded: "this month's searches are used up", quota_reached: "this month's searches are used up",
  trial_used: 'your free searches are used up', no_key: "it can't run for this workspace right now", no_api_key: "it can't run for this workspace right now",
  // an action on a sequence that was refused
  not_found: 'it is no longer there; refresh the page', lead_missing: 'the lead is no longer there', steps_missing: 'some of its emails are missing; create it again from the draft',
  invalid_step: 'that email is not part of this sequence', bad_subject: 'check the subject line', bad_body: 'check the message text',
  policy_unknown: 'the follow-up policy changed; refresh the page and read it again', not_uncertain: 'that send is already settled; refresh the page',
}
const own = (m: Record<string, string>, k: string): string | undefined => Object.hasOwn(m, k) ? m[k] : undefined
// One lowercase token is a stored code; anything with a space or a capital is already a sentence.
export const looksLikeCode = (v: string): boolean => /^[a-z0-9]+(?:[_:.-][a-z0-9]+)*$/.test(v)

export function codeText(code: string | null | undefined, fallback = 'no reason was recorded'): string {
  if (!code) return fallback
  if (code.startsWith('converted_')) return REASON.policy_stop
  return own(REASON, code) ?? (looksLikeCode(code) ? fallback : code)
}
// A failed request: a sentence from the server is shown as it is, a code never is.
export const errorText = (error: unknown, fallback: string): string => typeof error === 'string' && error && !looksLikeCode(error) ? error : fallback

const ACTION: Record<string, string> = {
  enabled: 'Autopilot turned on', disabled: 'Autopilot turned off', paused: 'Paused', resumed: 'Resumed', stopped: 'Stopped for now',
  sent: 'Email sent', send_failed: 'Email not sent', uncertain: 'We could not confirm whether an email was sent. Check your Sent folder',
  released: 'Email returned to you for review', skipped: 'Lead skipped', bounce: 'Email bounced', daily_cap: "Email held: today's sending limit was reached. It waits for the next sending day",
  launch_withdrawn: 'Automatic sending was withdrawn for your account', not_held: 'An email could not be held because its draft or play is gone',
  sequence_enroll_failed: 'Follow-ups could not be started for an email. You can follow up yourself', send_reserved: 'Email about to send',
  held_claims: 'Email held: it says something we could not confirm. Review it on the Outreach page',
  held_warmup: 'Email held: your first emails need your approval. Review it on the Outreach page',
  held_domain_cap: 'Email held: this company was already emailed in the last 7 days. It waits until the week is over',
}
// One line of the autopilot activity list.
export function activityText(action: string, detail: string | null): string {
  if (action === 'enabled') { const n = /^cap (\d+)$/.exec(detail ?? '')?.[1]; return n ? `${ACTION.enabled}, up to ${n} emails a day` : ACTION.enabled }
  if (action === 'bounce' && detail?.includes('@')) return `${ACTION.bounce} (${detail})`
  const fixed = own(ACTION, action)
  if (['paused', 'stopped', 'send_failed', 'released', 'skipped'].includes(action) && detail) {
    const why = codeText(detail, '')
    return why ? `${fixed}: ${why}` : fixed!
  }
  if (fixed) return fixed
  if (action.startsWith('held_')) return `Email held: ${codeText(action === 'held_spend' && detail ? detail : action.slice(5), 'it needs your review on the Outreach page')}`
  return 'Autopilot activity'
}

const REPLY: Record<string, string> = {
  positive: 'interested', negative: 'not interested', opt_out: 'opted out', auto: 'auto-reply', other: 'other',
  uncertain: 'needs your review', bounce_review: 'possible bounce - unverified',
  bounce: 'delivery failed', soft_bounce: 'temporary delivery issue', bounce_unmatched: 'unmatched delivery notice',
}
export const replyLabel = (c: string): string => own(REPLY, c) ?? 'other'

// The Social page's per-platform result of a check (lib/replies/threads.ts).
const PLATFORM: Record<string, string> = { ok: 'checked', disabled: 'turned off', unsupported: 'not available yet', no_consent: 'needs your consent in Settings',
  rate_limited: 'checked too often; try again later', credential_unreadable: 'reconnect it in Settings', no_session: 'connect it in Settings', worker_error: 'could not be checked; try again later' }
export const platformStatusText = (s: string): string => own(PLATFORM, s) ?? 'could not be checked'

const STATUS: Record<string, string> = { draft: 'draft', approved: 'approved', active: 'in progress', sending: 'sending', sent: 'sent', done: 'finished',
  completed: 'finished', replied: 'replied', stopped: 'stopped', skipped: 'skipped', uncertain: 'send not confirmed', failed: 'not sent' }
export const sequenceStatusText = (s: string): string => own(STATUS, s) ?? 'status not known'

// Why a page could not be read (lib/scan/fetch-page.ts FetchFail).
const PAGE: Record<string, string> = { blocked: 'the site blocked automatic reading', js_required: 'the page needs a browser to load', not_found: 'the page is gone', refused: 'the address is not one we can open' }
export const pageFailText = (f: string | null | undefined): string => own(PAGE, f ?? '') ?? 'the page did not load'
