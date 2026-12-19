// Whether a lead can be approved from the Leads page, and the contact line that decision rests on. One function for
// the card's button and the list's bulk Approve (#1038), so bulk can never approve a lead its own card would refuse.
// On top of approveState (lib/scan/lead-card.ts) it needs the recipient's address to be shown with a source.
import { discoverContact, isDiscoverLead } from '../../../lib/discover/card.ts'
import { publishedEmail, displayedEmailSource, emailsInText, type PublishedEmailLead } from '../../../lib/outreach/published-email.ts'
import type { ApproveState } from '../../../lib/scan/lead-card.ts'

type GateLead = PublishedEmailLead & Parameters<typeof discoverContact>[0]

export function contactGate(l: GateLead, c: { contact: string | null; contactNoPerson: string | null; approve: ApproveState }, personShown: boolean) {
  const contactLine = personShown ? c.contact : c.contactNoPerson
  const email = emailsInText(contactLine ?? '')[0]
  const discovered = discoverContact(l)?.email
  const citedContact = !isDiscoverLead(l) && l.contact_context && publishedEmail(l) === email?.toLowerCase()
    ? { ...l, evidence_excerpt: l.contact_context.excerpt, source_url: l.contact_context.source_url }
    : null
  const emailSource = email && (discovered?.address === email ? discovered.source
    : displayedEmailSource(l, email.toLowerCase()) || (citedContact && displayedEmailSource(citedContact, email.toLowerCase())))
  const recipient = isDiscoverLead(l) ? discovered?.address : publishedEmail(l)
  const approval: ApproveState = c.approve.ok && (!emailSource || email.toLowerCase() !== recipient?.toLowerCase())
    ? { ok: false, reason: 'The recipient needs a visible email source before you can approve.' }
    : c.approve
  return { contactLine, email, emailSource, recipient, approval }
}
