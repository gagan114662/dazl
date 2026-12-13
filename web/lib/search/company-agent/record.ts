// What of an agent's record is kept. The agent proposes; every part is accepted only through the proof checks the product
// already has, against the pages this research itself fetched. A part that fails is dropped and the rest stands.
//   buyer        lib/search/hermes-verify.ts verifyBuyerEvidence: the cited sentence is on the fetched page and the page names
//                the organisation. A rival is ruled out only on a sentence of a fetched page that names it and says what it sells.
//   place        the organisation is outside the place searched only when a town it is said to be in is printed on something
//                this research fetched and is not part of the place as typed (buyer-research-agent.ts officeElsewhere / namesPlace).
//   website, person, title, email, LinkedIn profile
//                verifyBuyerEvidence -> lib/discover/enrich.ts verifyContact, pickSeenProfile. An email whose domain takes no mail is dropped.
//   dated reason reason-day.ts checkReason: the quote on the fetched page, the page about this organisation, the day the page's own.
// Nothing is taken on the model's word, and nothing here knows a trade, a place or a job title.
import { isShown, type CheckedLead } from '../../discover/check.ts'
import { verifiedCompanyNames } from '../../discover/enrich.ts'
import { sameWebsite, phonesBeside, phonesIn } from '../buyer-candidate-filter.ts'
import { earlyProof, namesPlace, officeElsewhere } from '../buyer-research-agent.ts'
import { verifyBuyerEvidence } from '../hermes-verify.ts'
import { likelyEmail } from '../likely-email.ts'
import { checkReason, type DatedReason } from './reason-day.ts'
import { RECORD_FIELDS } from './prompt.ts'
import type { AgentPage } from './tools.ts'

/** A lead with the dated reason its research found. The same field, in the same shape, the dated-reason lane puts on CheckedLead. */
export type ResearchedLead = CheckedLead & { dated_reason?: DatedReason }
export type AgentRecord = Partial<Record<(typeof RECORD_FIELDS)[number], string | null>>
export interface RecordContext {
  place: string
  now: Date
  reasonDays: number
  /** true: the domain takes mail; false: it has no mail servers; null: could not be found out */
  mx: (domain: string) => Promise<boolean | null>
}
export interface RecordCheck {
  lead: ResearchedLead
  /** ruled out as a buyer, and how; null: not ruled out */
  ruled_out: 'competitor_excluded' | 'outside_service_area' | 'buyer_fit_not_established' | null
  /** each part the record proposed that did not pass, with why, in words the agent can act on */
  dropped: string[]
  /** for the search's own log: which parts stand */
  parts: { proof: boolean; website: boolean; person: boolean; title: boolean; email: boolean; linkedin: boolean; reason: 'dated' | 'undated' | 'none' }
}

const LIMITS: Partial<Record<(typeof RECORD_FIELDS)[number], number>> = { primary_business_quote: 600, evidence_quote: 1000, why: 1000, reason: 600, reason_quote: 600 }
/** Only the fields a record has, each a trimmed string of sensible length or null. */
export function cleanRecord(raw: unknown): AgentRecord {
  const out: AgentRecord = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of RECORD_FIELDS) {
    const value = (raw as Record<string, unknown>)[key]
    const text = typeof value === 'string' ? value.trim() : ''
    out[key] = text && text.length <= (LIMITS[key] ?? 500) ? text : null
  }
  return out
}
const fold = (t: string) => ' ' + t.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' '
const mailDomain = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase()

export function researchReason(lead: CheckedLead, pagesRead: number): string {
  if (!(lead.proof === 'confirmed' && isShown(lead))) return pagesRead ? 'buyer_evidence_not_verified' : 'no_readable_source'
  if (!lead.person) return 'no_verified_buying_role_person'
  if (lead.email) return lead.title ? 'verified_work_email' : 'own_name_email_role_unconfirmed'
  return lead.linkedin_url ? 'linkedin_only_no_verified_work_email' : 'no_verified_email_or_linkedin'
}

export async function checkRecord(candidate: CheckedLead, record: AgentRecord, pages: AgentPage[], ctx: RecordContext, counts: { turns: number }): Promise<RecordCheck> {
  const read = pages.filter(p => p.text), byUrl = new Map(pages.map(p => [p.url, p]))
  const dropped: string[] = []
  const research = (lead: CheckedLead, reason: string): CheckedLead['contact_research'] => ({ reason, pages_read: read.length, team_pages_read: 0, linkedin_match: !!lead.linkedin_url, turns: counts.turns })
  const none = { proof: false, website: false, person: false, title: false, email: false, linkedin: false, reason: 'none' as const }
  const out = (lead: ResearchedLead, why: NonNullable<RecordCheck['ruled_out']>): RecordCheck => ({ lead: { ...lead, contact_research: research(lead, why) }, ruled_out: why, dropped, parts: none })

  // The day the agent gave for its reason is offered to the existing check of the proof sentence too, when both stand on one page.
  const sameItem = !!record.reason_source_url && record.reason_source_url === record.evidence_url
  const answer = { ...record, signal: record.evidence_quote ?? null, signal_date: sameItem && /^\d{4}-\d{2}-\d{2}$/.test(record.reason_date ?? '') ? record.reason_date : null }
  let lead: ResearchedLead = await verifyBuyerEvidence(candidate, pages, answer, ctx.now, { narrowQuote: true })
  if (lead.buyer_excluded) return out(lead, 'competitor_excluded')

  // Fit, as the agent judged it. "unknown" says only that the pages read do not state its main business: the search's own look
  // at the page it was found on already took it for a buyer, and not knowing more is not a reason to refuse it.
  const relation = record.competitive_relation ?? 'unknown'
  const rival = relation === 'same_category' || relation === 'close_substitute'
  if (rival) dropped.push('It is ruled out as a rival, but without proof: primary_business_quote must be one sentence copied from a page you read (primary_business_source_url) that names the organisation and says what it sells or does.')
  if (rival || relation === 'not_a_buyer') return out({ ...lead, proof: 'unseen', signal_seen: false }, 'buyer_fit_not_established')
  // Outside the place searched: only on a town that something this research fetched prints, and that is not part of the place typed.
  const town = (record.located_in ?? '').split(',')[0].trim()
  const printed = town.length >= 3 && pages.some(p => fold(`${p.text ?? ''} ${p.search_title ?? p.title ?? ''} ${p.search_snippet ?? ''}`).includes(fold(town)))
  const officeAway = officeElsewhere(record.located_in, ctx.place)
  const away = (record.area === 'elsewhere' && officeAway && printed) || (record.area === 'in_named_place' && officeAway && printed && !namesPlace(record.evidence_quote, ctx.place))
  if (away) return out({ ...lead, proof: 'unseen', signal_seen: false }, 'outside_service_area')
  if (record.area === 'elsewhere') dropped.push('area "elsewhere" was not used to rule it out: located_in must be a town that a page you read prints for this organisation and that lies outside the place searched.')

  // The proof sentence did not pass: one sentence of the page it was found on that names it is tried instead, by the same check,
  // so a verified contact is not lost to a quote copied badly.
  if (!(lead.proof === 'confirmed' && isShown(lead))) {
    if (record.evidence_quote) dropped.push(`evidence_quote did not pass: it must be ONE sentence copied character for character from a page you read (evidence_url) that names ${JSON.stringify(candidate.company)}.`)
    const found = byUrl.get(candidate.evidence_url)
    const own = found?.text ? await earlyProof(candidate, found) : null
    if (own) lead = { ...own, domain: lead.domain, person: lead.person, title: lead.title, person_source_url: lead.person_source_url, email: lead.email, email_source_url: lead.email_source_url, linkedin_url: lead.linkedin_url }
  }
  if (record.why && lead.proof === 'confirmed' && isShown(lead)) lead = { ...lead, why: record.why }

  // What of the contact did not pass, said once each, in the check's own terms.
  if (record.domain && !lead.domain) dropped.push(`domain ${record.domain} is not established as its own website: read a page of that website that names the organisation.`)
  if (record.person && !lead.person) {
    const source = record.person_source_url ? byUrl.get(record.person_source_url) : undefined
    dropped.push(!source ? `person: person_source_url ${record.person_source_url ?? 'null'} is not a page or search result of this research.`
      : !source.text && /linkedin\.com\/in\//i.test(source.url) ? `person: the profile result reads ${JSON.stringify([source.search_title ?? source.title, source.search_snippet ?? null])}; its title must name this person and this organisation as the current employer, and title must be a role that text prints.`
      : !source.text ? `person: ${source.url} was not read. Read it, or cite a page you did read.`
      : `person: on ${source.url} the title must be printed within a few words of the name, copied exactly; on a page that is not the organisation's own website the organisation's name must stand there too.`)
  } else if (record.person && lead.person && record.title && !lead.title) dropped.push('title was dropped: no page read prints that role beside the name. The person stands without a role.')
  if (record.email && !lead.email) dropped.push('email was dropped: it must be printed on a page you read (email_source_url) on the organisation\'s own website or domain, and be this person\'s own address, not a shared inbox.')
  if (record.linkedin_url && !lead.linkedin_url) dropped.push('linkedin_url was dropped: it must be the exact address of a profile a search result returned, whose result title begins with this person\'s name and names this organisation as the current employer.')
  // A printed address at a domain that takes no mail cannot reach anyone.
  if (lead.email && await ctx.mx(mailDomain(lead.email)) === false) {
    dropped.push('email was dropped: its domain has no mail servers.')
    lead = { ...lead, email: null, email_source_url: null }
  }

  // The dated reason: kept only as far as the fetched page carries it.
  let reason: RecordCheck['parts']['reason'] = 'none'
  if (record.reason || record.reason_quote || record.reason_source_url) {
    const page = record.reason_source_url ? byUrl.get(record.reason_source_url) : undefined
    if (!record.reason || !record.reason_quote || !page) dropped.push(`reason was dropped: it needs reason, reason_quote and reason_source_url, and the source must be a page you read${record.reason_source_url && !page ? ` (${record.reason_source_url} is not one)` : ''}.`)
    else {
      const names = verifiedCompanyNames(lead.company, lead.domain, new Map(pages.map(p => [p.url, p])))
      const verdict = checkReason({ company: lead.company, domain: lead.domain }, names, { reason: record.reason, quote: record.reason_quote, url: page.url, day: record.reason_date ?? null }, page, { now: ctx.now, windowDays: ctx.reasonDays })
      if (verdict.state === 'refused') dropped.push(`reason was dropped: ${verdict.why}.`)
      else {
        lead = { ...lead, dated_reason: verdict.reason }
        reason = verdict.state
        if (verdict.state === 'undated') dropped.push(`reason is kept without a date: ${verdict.why}.`)
      }
    }
  }

  // A named person with no printed address of their own: the likely one, worked out from the format the organisation's own
  // pages show, kept only when that domain takes mail. Stored and shown as likely, never as a verified contact.
  if (lead.person && !lead.email && lead.domain) {
    const likely = likelyEmail(lead.person, lead.domain, pages)
    if (likely && await ctx.mx(lead.domain) === true) lead = { ...lead, likely_email: likely.address, likely_email_source_url: likely.learned_from }
  }
  // The telephone numbers it prints, used only to tell which names of one search share a number.
  const ownPages = lead.domain ? read.filter(p => { try { return sameWebsite(new URL(p.url).hostname, lead.domain) } catch { return false } }) : []
  const phones = ownPages.length ? [...new Set(ownPages.flatMap(p => phonesIn(p.text!)))].slice(0, 6) : phonesBeside(byUrl.get(lead.evidence_url)?.text ?? '', lead.company)
  if (phones.length) lead = { ...lead, phones }

  lead = { ...lead, contact_research: research(lead, researchReason(lead, read.length)) }
  return { lead, ruled_out: null, dropped, parts: { proof: lead.proof === 'confirmed' && isShown(lead), website: !!lead.domain, person: !!lead.person, title: !!lead.title, email: !!lead.email, linkedin: !!lead.linkedin_url, reason } }
}

const stands = (lead: CheckedLead) => lead.proof === 'confirmed' && isShown(lead)
const reach = (lead: CheckedLead) => (lead.person ? (lead.email || lead.linkedin_url ? 2 : 1) : 0)
/** Two checked records of one company, an earlier and a later one: what either proved is kept. The later record's word stands
 *  where both proved something; a part only the earlier one proved (a contact, a dated reason, the proof sentence) is not lost
 *  to a later answer that left it out. A record that rules the company out is taken as it is. */
export function mergeChecks(earlier: RecordCheck, later: RecordCheck): RecordCheck {
  if (later.ruled_out || earlier.ruled_out) return later
  const a = earlier.lead, b = later.lead
  const base = stands(b) || !stands(a) ? b : a
  const from = reach(b) >= reach(a) ? b : a, other = from === b ? a : b
  let contact = { person: from.person, title: from.title, person_source_url: from.person_source_url, email: from.email, email_source_url: from.email_source_url, linkedin_url: from.linkedin_url, likely_email: from.likely_email, likely_email_source_url: from.likely_email_source_url }
  // The same person in both: the role, the address and the profile either of them proved are all kept.
  if (from.person && from.person === other.person) contact = {
    ...contact,
    title: from.title ?? other.title, person_source_url: from.title || !other.title ? from.person_source_url : other.person_source_url,
    email: from.email ?? other.email, email_source_url: from.email ? from.email_source_url : other.email_source_url,
    linkedin_url: from.linkedin_url ?? other.linkedin_url,
  }
  const reason = b.dated_reason?.date ? b.dated_reason : a.dated_reason?.date ? a.dated_reason : b.dated_reason ?? a.dated_reason
  const pagesRead = Math.max(a.contact_research?.pages_read ?? 0, b.contact_research?.pages_read ?? 0)
  let lead: ResearchedLead = { ...base, domain: b.domain ?? a.domain, ...contact, phones: b.phones ?? a.phones }
  if (reason) lead.dated_reason = reason
  else delete lead.dated_reason
  lead = { ...lead, contact_research: { reason: researchReason(lead, pagesRead), pages_read: pagesRead, team_pages_read: 0, linkedin_match: !!lead.linkedin_url, turns: b.contact_research?.turns ?? a.contact_research?.turns } }
  return { lead, ruled_out: null, dropped: later.dropped, parts: { proof: stands(lead), website: !!lead.domain, person: !!lead.person, title: !!lead.title, email: !!lead.email, linkedin: !!lead.linkedin_url, reason: reason ? (reason.date ? 'dated' : 'undated') : 'none' } }
}
