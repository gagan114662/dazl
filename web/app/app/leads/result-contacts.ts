import { discoverContact, discoverRequestReply, emailOnCompanySite, isDiscoverLead } from '../../../lib/discover/card.ts'
import { isUnconfirmedTimingResearch } from '../../../lib/lead-state.ts'
import { deliverabilityBlocked } from '../../../lib/outreach/contact-route.ts'
import { countryOfSite, phoneKey, toE164 } from '../../../lib/outreach/phone.ts'
import { domainReviewFor } from '../../../lib/outreach/domain-review-view.ts'
import { classifyPurpose, displayedEmailSource, emailSourceUrl, publishedContact, PUBLISHED_EMAIL_RE, type PublishedEmailLead } from '../../../lib/outreach/published-email.ts'
import { displayedCompanyPhones } from '../../../lib/scan/displayed-company-phones.ts'
import { discoveryDisplayEvidence } from '../../../lib/scan/lead-card.ts'

type Fact = NonNullable<PublishedEmailLead['enrichments']>[number] & { suppressed?: number | null; source_date?: string | null }
export type ResultContactLead = Omit<PublishedEmailLead, 'enrichments'> & {
  id: string; company: string; company_domain: string | null; enrichments?: Fact[]
  name?: string | null; source_kind?: string | null; review_reason?: string | null
  window_held?: boolean | null; gate_held?: boolean | null; event_date?: string | null
  quarantined_at?: number | null; recipient_refused?: string | null; email_cannot_receive_mail?: boolean
  legacy_alternate_email?: string
  company_first_published_email?: { address: string; source_url: string; display_only: true } | null
}

function sourcedAddress(lead: ResultContactLead) {
  if (lead.recipient_refused || lead.email_cannot_receive_mail || discoverRequestReply(lead)) return null
  const rows = lead.enrichments ?? []
  const discover = isDiscoverLead(lead)
  // Discovery promotes proven buyer addresses and company inboxes after its
  // identity checks. Raw crawl evidence may belong to a different employee.
  const found = discoverContact(lead)?.email
  if (discover && !found) return null
  const alternate = !discover ? lead.legacy_alternate_email : undefined
  const displayed = found ? discoveryDisplayEvidence(lead, found.address) : lead
  const published = publishedContact(displayed)
  if (!alternate && published?.purpose === 'non-sales') return null
  let email = found?.address ?? alternate ?? published?.email
  let source = found?.source ?? (email && displayedEmailSource(lead, email))
  if (!source && email && !discover && !alternate && lead.contact_context) {
    source = displayedEmailSource({ ...lead, evidence_excerpt: lead.contact_context.excerpt, source_url: lead.contact_context.source_url }, email)
  }
  // The panel can separately show a cited company address. This is evidence only,
  // never a draft recipient, proof of deliverability or a named buyer.
  const display = lead.company_first_published_email
  if (!source && !alternate && display?.display_only === true) {
    email = display.address
    source = display.source_url
  }
  if (!email || !PUBLISHED_EMAIL_RE.test(email) || !emailSourceUrl(source)) return null
  const address = email.trim().toLowerCase()
  // The server's alternate verdict also accounts for mailbox checks not included in enrichment rows.
  if (classifyPurpose(address, alternate ? null : displayed.contact_context).purpose === 'non-sales' ||
      rows.some(r => r.kind === 'email' && r.suppressed && r.value.trim().toLowerCase() === address) ||
      (!alternate && deliverabilityBlocked(address, rows)) || domainReviewFor(displayed, displayed.enrichments).state === 'required') return null
  if ((discover || (!alternate && display?.display_only)) && !emailOnCompanySite(address, source, lead.company_domain)) return null
  return address
}

// The server removes suppressed phone records before serializing results. Use the
// very same main-line proof and observation-date checks as the open lead panel.
export function resultContacts(lead: ResultContactLead) {
  if (lead.quarantined_at != null || lead.review_reason) return { email: null, lines: [] }
  const lines = displayedCompanyPhones({ ...lead, enrichments: lead.enrichments?.filter(row => !row.suppressed) })
  return { email: sourcedAddress(lead), lines }
}

// A timing hold can be browsed, never promoted to a verified buyer. For
// discovery, resultContacts already restricts previews to discoverContact's
// cited email (ResearchPublishedEmail) and displayedCompanyPhones.
export function researchResultContacts(lead: ResultContactLead) {
  if (!isDiscoverLead(lead) || lead.review_reason != null || lead.quarantined_at != null ||
      lead.window_held || lead.gate_held || !isUnconfirmedTimingResearch(lead) ||
      lead.recipient_refused || lead.enrichments?.some(row => row.suppressed)) return { email: null, lines: [] }
  return resultContacts(lead)
}

export function hasResearchContact(lead: ResultContactLead) {
  const contact = researchResultContacts(lead)
  return !!contact.email || contact.lines.length > 0
}

export function contactTotals(leads: ResultContactLead[], researchIds?: ReadonlySet<string>) {
  const companies = new Set<string>(), emails = new Set<string>(), lines = new Set<string>()
  const byLead = new Map<string, ReturnType<typeof resultContacts>>()
  for (const lead of leads) {
    const name = lead.company?.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
    if (name) companies.add(name)
    const contact = researchIds?.has(lead.id) ? researchResultContacts(lead) : resultContacts(lead)
    if (contact.email) emails.add(contact.email)
    for (const phone of contact.lines) lines.add(phoneKey(toE164(phone.number, countryOfSite(lead.company_domain)) ?? phone.number))
    if (contact.email || contact.lines.length) byLead.set(lead.id, contact)
  }
  return { companies: companies.size, emails: emails.size, lines: lines.size, byLead }
}
