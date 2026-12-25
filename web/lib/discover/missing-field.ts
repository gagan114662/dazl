// #1402: one missing field of a saved lead, looked up again on its own. Pure (no db or network imports) so the Leads page offers
// exactly what the server will run (lib/discover/rerun-field.ts), and says what it costs before anything runs.
//
// What exists to look a field up without a search: the free read of the company's own website (lib/connectors/sitecrawl.ts, the
// pass a search runs for each shown lead once it finishes). It needs the lead's website, so it can fill a named person or a
// published email. A missing website itself needs a web search, and a paid web search is only reserved and settled while its
// search runs (lib/scan/spend-cap.ts), so that field is not offered here: nothing runs and nothing is charged.
import { discoverContact, discoverSite, isDiscoverLead } from './card.ts'

export const RERUN_FIELDS = ['website', 'person', 'email'] as const
export type RerunField = typeof RERUN_FIELDS[number]
export const isRerunField = (v: unknown): v is RerunField => typeof v === 'string' && (RERUN_FIELDS as readonly string[]).includes(v)

export const FIELD_LABEL: Record<RerunField, string> = { website: 'Company website', person: 'Named person', email: 'Published email' }
// The button for each field the website read can answer, and what the card says when the lookup ends. Plain words only.
export const LOOKUP_ACTION: Record<RerunField, string> = { website: 'Look for the company website again', person: 'Look for a named person again', email: 'Look for a published email again' }
export function lookupMessage(field: RerunField, status: string | undefined, value: string | null | undefined): string {
  if ((status === 'found' || status === 'already_present') && value) return `${field === 'email' && status === 'already_present' ? 'Work email' : FIELD_LABEL[field]} found: ${value}. Nothing was charged.`
  if (status === 'nothing_new') return `The company's website does not print ${field === 'person' ? 'a named person' : 'an email'} on the pages read, so the field stays empty. Nothing was charged.`
  if (status === 'unreadable') return "The company's website could not be read just now. Nothing was changed or charged. Try again later."
  return 'Could not confirm the result. Refresh the lead and try again.'
}
export const FREE_LOOKUP = "Free. dazl reads the company's own website again. No paid search runs, and nothing is charged to this search or to your account."
export const NEEDS_SEARCH = "Finding a company's website needs a web search, and that only runs as part of a search. It cannot be looked up on its own."
export const NEEDS_WEBSITE = "This is read from the company's own website, and this lead has no website yet."
export const NOT_SHOWN = 'Only a lead that is shown, not rejected and not waiting for your review, can have a field looked up again.'
export const OLDER_LEAD = 'This lead has its own Find contact step.'

// lookup 'free': the server runs it at no cost. 'none': nothing can be looked up for this field on its own.
export interface FieldOffer { field: RerunField; label: string; missing: boolean; lookup: 'free' | 'none'; cost_usd: 0 | null; says: string }
export type OfferLead = Parameters<typeof discoverContact>[0] & { review_reason?: string | null; quarantined_at?: number | null; evidence_purged_at?: number | null }

// Why no field of this lead can be looked up again, in plain words; null when its fields can be offered.
export function rerunRefusal(lead: OfferLead): string | null {
  if (!isDiscoverLead(lead)) return OLDER_LEAD
  if (lead.review_reason || lead.quarantined_at || lead.evidence_purged_at) return NOT_SHOWN
  return null
}

export function missingFieldOffers(lead: OfferLead): FieldOffer[] {
  if (rerunRefusal(lead)) return []
  const site = discoverSite(lead.company_domain), contact = discoverContact(lead)
  const fromSite = (field: 'person' | 'email', missing: boolean): FieldOffer => ({ field, label: FIELD_LABEL[field], missing,
    lookup: missing && site ? 'free' : 'none', cost_usd: missing && site ? 0 : null, says: !missing ? '' : site ? FREE_LOOKUP : NEEDS_WEBSITE })
  return [
    { field: 'website', label: FIELD_LABEL.website, missing: !site, lookup: 'none', cost_usd: null, says: site ? '' : NEEDS_SEARCH },
    fromSite('person', !contact?.person),
    fromSite('email', !contact?.email),
  ]
}

// The field's value as the card reads it, with the page it was read on.
export function fieldValue(lead: OfferLead, field: RerunField): { value: string; source_url: string | null } | null {
  if (field === 'website') { const site = discoverSite(lead.company_domain); return site ? { value: site, source_url: null } : null }
  const contact = discoverContact(lead)
  if (field === 'person') return contact?.person ? { value: [contact.person.name, contact.person.title].filter(Boolean).join(', '), source_url: contact.person.source } : null
  return contact?.email ? { value: contact.email.address, source_url: contact.email.source } : null
}
