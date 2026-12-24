// Copy-out (Refs #2198), client-safe: what the Outreach page puts on the clipboard and in the "Open in my email app" link
// when no mailbox is connected and the person sends an approved email themselves. Plain text only; nothing here reads
// the store or sends anything.
import { ACCOUNT_COOLDOWN_WORDS, ACCOUNT_CONTACTED_SINCE_WORDS, RECIPIENT_COOLDOWN_WORDS, RECIPIENT_CONTACTED_SINCE_WORDS } from './recipient-cooldown.ts'

export interface CopyOutEmail { to: string; subject: string; body: string }

// What the list carries for an approved email when no mailbox can send it: the email to copy (with the words revision
// that "I sent it" must name), or why it is held.
export type CopyOutView = { email: CopyOutEmail; words_rev: number } | { held: string }

// WhatsApp click-to-chat for an approved email (contact depth): one link per number the company publishes on its own
// website, each opening WhatsApp with the approved words (footer and unsubscribe link included). The person sends it
// themselves, then records it with "I sent it on WhatsApp", naming the number and the words revision.
export type WhatsAppView = { numbers: { e164: string; printed: string; source_url: string; href: string }[]; words_rev: number }

// The one follow-up after an email the person sent themselves. dazl never sends it: it is shown as another email to copy
// out only when every guard allows it (reply freshness included), and held with a plain reason otherwise.
export type ManualFollowupView =
  | { state: 'sent'; at: number }
  | { state: 'held'; reason: string }
  | { state: 'scheduled'; due_at: number }
  | { state: 'ready'; due_at: number; email: CopyOutEmail }

// The clipboard text: who it goes to, the subject, then the body exactly as it would be sent.
export function copyOutText(e: CopyOutEmail): string {
  return `To: ${e.to}\nSubject: ${e.subject}\n\n${e.body}`
}

// Many email apps and browsers cut or refuse a mailto: link much past 2,000 characters, so a longer one is not offered:
// the page offers Copy instead and says why.
export const MAILTO_MAX = 2000

// RFC 6068: every value percent-encoded, line breaks as CRLF (%0D%0A). The address keeps its @ so every app reads it.
export function mailtoHref(e: CopyOutEmail): string | null {
  const at = e.to.lastIndexOf('@')
  if (at < 1 || at === e.to.length - 1 || /[\s<>,;?&]/.test(e.to)) return null
  const enc = (v: string) => encodeURIComponent(v.replace(/\r\n|\r|\n/g, '\r\n'))
  const href = `mailto:${encodeURIComponent(e.to.slice(0, at))}@${encodeURIComponent(e.to.slice(at + 1))}?subject=${enc(e.subject)}&body=${enc(e.body)}`
  return href.length <= MAILTO_MAX ? href : null
}

// Plain words for every reason an email cannot be copied out or recorded as sent (copyOutBlockReason in
// lib/outreach/service.ts and the follow-up holds in lib/outreach/copy-out.ts). Never a raw code on the page.
export const COPY_OUT_WORDS: Record<string, string> = {
  not_found: 'This email is no longer there. Reload the page.',
  authority_unreadable: 'We couldn’t check whether it’s safe to send. Nothing was sent. Try again shortly.',
  undeliverable: 'This address can’t receive email. Nothing was sent.',
  not_approved: 'Approve this email first.',
  changed_since_approval: 'The email changed after approval. Approve it again, then copy the new words.',
  suppressed: 'This address unsubscribed, so it will not be emailed.',
  recipient_cooldown: RECIPIENT_COOLDOWN_WORDS,
  account_cooldown: ACCOUNT_COOLDOWN_WORDS,
  recipient_contacted_since_approval: RECIPIENT_CONTACTED_SINCE_WORDS,
  account_contacted_since_approval: ACCOUNT_CONTACTED_SINCE_WORDS,
  copy_out_sequence: 'This email starts a 3-step sequence, which sends its later steps from a connected mailbox. Connect your mailbox to send it.',
  sender_identity_missing: 'Add your name and mailing address in the form at the top of this page first. They go at the end of the email.',
  converted: 'This person is already a customer, so no sales email goes to them.',
  daily_cap: 'You have reached today\'s limit for emails. More tomorrow, to keep your mailbox safe.',
  paused: 'Sending is paused in Settings. Resume it there first.',
  already_uncertain: 'Another email may or may not have gone out. Check your Sent folder and settle it below first.',
  already_sending: 'This email is being sent right now.',
  reply_sync_stale: 'You have emailed this address before, and dazl cannot check for their reply or unsubscribe. Check your inbox before writing again.',
  not_sales_contact: 'The published address is for recruitment, support, privacy or another restricted purpose, so it is not emailed.',
  test_tenant_recipient: 'This test workspace can only contact its approved test inbox.',
  personal_email: 'This is a personal email address, so dazl will not email it.',
  fixture_recipient: 'This is a test-only address, so it is never emailed.',
  lead_ungraded: 'This lead could not be graded, so it cannot be emailed. Run the search again to grade it.',
  lead_excluded: 'This company is on your reviewed exclusions, so it cannot be emailed.',
  lead_existing_customer: 'This company is on the customer list you gave dazl, so it is not emailed.',
  lead_currentness_unconfirmed: 'The timing of this lead is unconfirmed, so it cannot be emailed yet.',
  lead_evidence_withdrawn: 'The lead confirmation behind this email was withdrawn. Re-confirm the lead on the Leads page first.',
  lead_research_only: 'This lead is research only now, so this email is not copied out or recorded as sent.',
  lead_needs_review: 'This lead needs your review again. Check its source on Leads before sending this email.',
  lead_shared_inbox: 'This email goes to a shared inbox (such as info@ or sales@), which is not a contact, so it is not copied out or recorded as sent.',
  domain_unconfirmed: 'The website behind this email is not confirmed as the right company. Confirm it on the Leads page first.',
  review_unreadable: 'The website check could not be read just now. Try again in a minute.',
  lead_quarantined: 'This lead is held for review, so it cannot be emailed.',
  recipient_provenance_missing: 'This address is not published on the company\'s own website, so it is not emailed.',
  lead_missing: 'The lead behind this email is no longer there.',
  followup_not_due: 'This follow-up is not due yet. Give them a few days to reply first.',
  not_sent_manually: 'Only an email you sent yourself has a follow-up to send yourself.',
  phone_not_published: 'That number is not published on the company\'s own website, so it is not messaged.',
  phone_opted_out: 'This number asked not to be contacted, so it is not messaged.',
  sent_on_whatsapp: 'You sent this one on WhatsApp, and dazl cannot read that chat. Check it for their answer before you write again.',
}

// The follow-up hold that matters most after an email the person sent themselves: dazl reads no replies to it.
export const FOLLOWUP_HELD_WORDS: Record<string, string> = {
  reply_sync_stale: 'dazl cannot see replies or unsubscribes to an email you sent yourself, so it will not line up a follow-up that could land after they answered. Check your inbox. If they have not replied, you can write again from your email app, or connect your mailbox so dazl can check for you.',
}

export const copyOutWords = (code: string): string => COPY_OUT_WORDS[code] ?? 'This email is held for now, so it cannot be sent.'
export const followupHeldWords = (code: string): string => FOLLOWUP_HELD_WORDS[code] ?? copyOutWords(code)
