// Fixed customer-facing copy only. Neither a proxy error nor a future server
// error can supply the message, navigation target or draft identity.
import { ACCOUNT_COOLDOWN_WORDS, RECIPIENT_COOLDOWN_WORDS } from './recipient-cooldown.ts'
export type DraftFeedback = { id: string | null; text: string; business?: boolean }
// #1711: a request refused before anything was read or changed. Both carry no message code of their own, so they used to be
// reported as an unknown outcome ("we couldn't confirm the send"). accessCode names them; every action uses these words.
export const accessCode = (status: number, error: unknown): string =>
  status === 401 ? 'signed_out' : typeof error === 'string' ? error : ''
export const ACCESS_WORDS: Record<'signed_out' | 'forbidden', string> = {
  signed_out: 'You are signed out, so nothing was changed or sent. Sign in again in another tab, then try again here.',
  forbidden: 'Your role in this workspace does not allow this, so nothing was changed or sent. Ask a workspace owner for access.',
}
const refusal: Record<string, string> = {
  forbidden: ACCESS_WORDS.forbidden,
  public_sector_non_buyer: 'This is a public-sector organization, which is not a buyer for what you sell, so no draft was created.',
  lead_quarantined: 'You rejected this lead. Restore it on Leads before creating a draft.',
  seller_context_required: 'Add your company name in Business, then try creating the draft again.',
  seller_offer_required: 'Fill in What you sell in Business, then try creating the draft again.',
  offer_conflict: 'Check what this search is selling on its campaign page before drafting.',
  offer_unreadable: 'We couldn’t read the offer for this search. Try again shortly.',
  domain_unconfirmed: 'Check that the website belongs to this company before drafting.',
  sales_hiring_check_failed: 'This lead did not pass the required hiring check. Run a new search to check it again.',
  lead_currentness_unconfirmed: 'The evidence does not confirm a current reason to reach out. Review the source first.',
  lead_not_verified: 'Check the evidence for this lead before drafting.',
  not_found: 'This lead is no longer available. Refresh your results.',
  no_email_contact: 'Find a named work email on the company website before drafting.',
  not_sales_contact: 'This address is reserved for another purpose. Choose a sales contact instead.',
  undeliverable: 'This address cannot receive mail. Choose another published contact.',
  undeliverable_address: 'This address cannot receive mail. Choose another published contact.',
  test_tenant_recipient: 'This test workspace can only contact its approved test inbox.',
  personal_email: 'Choose a work email published by the company.',
  fixture_recipient: 'This example contact cannot receive email.',
  lead_ungraded: 'The fit check is incomplete. Run the search again.',
  lead_excluded: 'Your search excludes this company.',
  lead_existing_customer: 'This company is on the customer list you gave dazl.',
  suppressed: 'This contact has opted out or is on your do-not-contact list.',
  recipient_cooldown: RECIPIENT_COOLDOWN_WORDS,
  account_cooldown: ACCOUNT_COOLDOWN_WORDS,
  already_drafted: 'A message already exists for this lead. Check Drafts before continuing.',
}
const unconfirmed = 'We couldn’t confirm whether the draft was saved. Check Drafts before trying again.'
const draftId = (id: unknown): id is string => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)
export async function requestDraft(lead: string, likely: boolean, request: typeof fetch = fetch): Promise<DraftFeedback> {
  try {
    const r = await request('/api/outreach', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(20000),
      body: JSON.stringify(likely ? { lead_id: lead, likely: true } : { lead_id: lead }),
    })
    const j = await r.json().catch(() => null)
    if (r.ok) return draftId(j?.id) ? { id: j.id, text: 'Draft created. Review it before approving.' } : { id: null, text: unconfirmed }
    const code = typeof j?.code === 'string' ? j.code : r.status === 403 && j?.error === 'forbidden' ? 'forbidden' : ''
    if (r.status === 409 && code === 'already_drafted') {
      // #1711: ask for this lead's email by name; the plain list is only the newest 200.
      const list = await request(`/api/outreach?lead_id=${encodeURIComponent(lead)}`, { signal: AbortSignal.timeout(15000) })
      const messages = list.ok ? (await list.json())?.messages : null
      const prior = Array.isArray(messages) && messages.find(m => m?.lead_id === lead && ['draft', 'approved'].includes(m.status) && draftId(m.id))
      if (prior) return { id: prior.id, text: 'Your saved draft is ready to review.' }
    }
    if (r.status === 401) return { id: null, text: 'Sign in again to create a draft.' }
    if (r.status === 429) return { id: null, text: 'Wait a moment before creating another draft.' }
    if (r.status < 500 && Object.hasOwn(refusal, code)) {
      return { id: null, text: refusal[code], business: code === 'seller_context_required' || code === 'seller_offer_required' }
    }
  } catch { /* A lost response is not evidence that no draft exists. */ }
  return { id: null, text: unconfirmed }
}

// The editor saves literal text. Do not let common merge fields reach a
// prospect as-is. Ordinary punctuation, such as a price range, is allowed.
export function hasDraftPlaceholder(subject: string, body: string): boolean {
  const token = /\{\{?\s*(?:(?:first|last|full|company|business|contact|sender|prospect)[ _-]?name|company|name|email|job[ _-]?title|role)\s*\}\}?/i
  return token.test(subject) || token.test(body)
}
export const placeholderWarning = 'Replace the placeholder in the subject or message with the actual details before saving.'
