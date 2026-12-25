import { NO_CONFIRMED_WORK_EMAIL, personalMailbox } from '../outreach/work-mailbox.ts'
import { isGenericInbox, nameBound, tiedToName } from '../outreach/generic-inbox.ts'
export { tiedToName }
import { isPersonName } from '../people/job-title-name.ts'
import { PROVIDER_CATCH_ALL_SAID, PROVIDER_EMAIL_LABEL, PROVIDER_EMAIL_SAID, PROVIDER_EMAIL_SOURCE } from '../people/provider-email.ts'
import { EMAIL_CANNOT_RECEIVE_MAIL, mailboxReadiness, positiveMailRoute, recordedDeliverability, WORK_EMAIL_UNCONFIRMED } from '../outreach/contact-route.ts'
import { classifyPurpose } from '../outreach/published-email.ts'
import { CAUSE_TEXT, uncheckableCause } from '../lead-state.ts'
import { windowStatus } from '../scan/window.ts'
import { eventDayVerified } from '../scan/scoreboard.ts'
import { hasDiscoveryEventDate } from './timing.ts'
import { asksForPublicBody, isPublicSectorBody } from '../non-buyer.ts'
import { REASON_MAX_AGE_DAYS_DEFAULT, reasonLimitDays, reasonStale, reasonStaleHold } from './reason-dates.ts'
import { hotSignalKind, hotSignalWithinWindow, HOT_SIGNAL_LABEL } from '../search/hot-signals.ts'
// What a lead from the Claude discovery lane says about itself on its card: how sure dazl is, and plainly what is missing
// (launch brief, Step 3: a missing date, person or website lowers confidence and is said; it never hides the lead).
export interface DiscoverCardLead {
  source_kind?: string | null; confidence: number | null; event_date: string | null; date_status?: string | null; timing_note?: string | null
  name: string; company_domain: string | null; enrichments?: { kind: string; connector?: string }[]
}
export const isDiscoverLead = (l: { source_kind?: string | null }): boolean => l.source_kind === 'discover'
export function discoverConfidence(l: Pick<DiscoverCardLead, 'confidence'>): 'high' | 'medium' | 'low' {
  const c = l.confidence ?? 0
  return c >= 80 ? 'high' : c >= 60 ? 'medium' : 'low'
}
export function discoverMissing(l: DiscoverCardLead): string[] {
  const missing: string[] = []
  if (!l.event_date) missing.push('a date for the signal')
  else if (l.date_status !== 'verified') missing.push(l.timing_note ? 'the event date confirmed by the source' : 'the date confirmed on the page')
  if (!namesPerson(l)) missing.push('a named person')
  if (!discoverSite(l.company_domain)) missing.push('the company website')
  return missing
}
// A person is named when the run's person row, or else the lead's own name, is a person's full name and not a job title (#1250, #1183).
const rowName = (value: string) => { const i = value.indexOf(', '); return (i < 0 ? value : value.slice(0, i)).trim() }
function namesPerson(l: { name?: string | null; enrichments?: { kind: string; connector?: string; value?: string }[] }): boolean {
  const p = (l.enrichments ?? []).find(e => e.kind === 'person' && (e.connector === undefined || e.connector === 'discover'))
  // a person row sent without its value (a list that carries only the kinds) cannot be judged here and counts, as before
  return p ? p.value === undefined || isPersonName(rowName(p.value)) : isPersonName(l.name)
}
// GetFoolish/dazl-qa#15: the conditions of the request that the lead's proof page did not show (or, for a lead in review, appears to contradict), in
// the request's own words, as the run stored them. null when the run stored none.
export const CONDITION_UNCONFIRMED = 'condition_unconfirmed', CONDITION_CONTRADICTED = 'condition_contradicted'
export function discoverUnconfirmed(l: { source_kind?: string | null; enrichments?: { kind: string; connector?: string; value?: string }[] | null }): string | null {
  if (!isDiscoverLead(l)) return null
  const of = (kind: string) => (l.enrichments ?? []).flatMap(e => e.connector === 'discover' && e.kind === kind && e.value ? [e.value] : [])
  const contradicted = of(CONDITION_CONTRADICTED), unconfirmed = of(CONDITION_UNCONFIRMED)
  if (contradicted.length) return `The evidence appears to contradict: ${contradicted.join('; ')}`
  return unconfirmed.length ? `Not confirmed: ${unconfirmed.join('; ')}` : null
}
export function discoverLine(l: DiscoverCardLead): string {
  const missing = discoverMissing(l)
  return `Confidence: ${discoverConfidence(l)}. ${missing.length ? `Missing: ${missing.join('; ')}.` : 'Dated signal, proof page, person and website all found.'}`
}

// Where each fact on a discovery lead came from (#1401): the page that proves the signal, the page that names the person, the page
// that prints the email. Only links the run stored; nothing is inferred.
export interface FieldSource { field: 'signal' | 'person' | 'email' | 'linkedin'; label: string; url: string }
export function discoverSources(l: { source_url?: string | null; name?: string | null; company_domain?: string | null; enrichments?: Row[] }): FieldSource[] {
  const out: FieldSource[] = []
  if (l.source_url) out.push({ field: 'signal', label: 'Signal', url: l.source_url })
  // The same person, address and profile the card shows (discoverContact, below): the named person's own address, never a shared inbox
  // or a colleague's stored beside it, and a person's profile (/in/...), never a company page.
  const c = discoverContact({ ...l, source_kind: 'discover' })
  if (c?.person?.source) out.push({ field: 'person', label: 'Person', url: c.person.source })
  if (c?.email) out.push({ field: 'email', label: c.email.source === PROVIDER_EMAIL_SOURCE ? 'Email (found by lookup)' : 'Email', url: c.email.source })
  const profile = c?.person?.linkedin?.trim()
  if (profile && PROFILE.test(profile)) out.push({ field: 'linkedin', label: 'LinkedIn', url: profile })
  return out
}

// The person and the published email a discovery lead carries, with the pages they came from. These are the rows the run stored
// (connector 'discover'); nothing is matched, ranked or inferred here. The person was chosen by the run for this seller's offer.
// email: the person's or company's own published address. A shared inbox (info@, sales@ ...) is never one (#1250); sharedInbox says one was published.
// companyInbox: the email is the company's own published inbox (info@, hello@ ...), shown only when no named person's own address is
// published (product call 2026-12-14, contact depth). The card says so; it is never shown as the person's own address, it never makes
// the lead Ready (owner 2026-12-25; #2606: it reaches a desk, not a person), and it is approvable only beside a named owner
// (discoverOwnerInbox, #2704).
export interface DiscoverContact { person: { name: string; title: string | null; linkedin: string | null; source: string | null } | null; email: { address: string; source: string } | null; sharedInbox: boolean; otherAddress: boolean; companyInbox?: boolean }
export const PAGE_PROVEN_EMAIL_LABEL = 'email verified on source page'
// Owner decision 2026-12-12: an address that does not spell the person's name is still theirs when the page prints it right
// beside their name (MoroM@ beside "Kathleen Moro, Principal"). It is stored under its own label, so the card can tell it from an
// address that carries the name, and it is never a shared inbox.
export const PAGE_BESIDE_NAME_EMAIL_LABEL = 'email printed beside their name on source page'
// Product call (Quest for the owner, 2026-12-14, contact depth): for a small local business the inbox it publishes on its own website
// (info@, hello@, contact@ ...) is shown as the way to reach it when no named person's own address is published; it never makes the
// lead Ready (stateWith), it is an approvable contact (discoverApprove) and a draft recipient (lib/outreach/service.ts) only beside a
// named owner (discoverOwnerInbox below, #2704), and never one an automatic sender writes to (lib/outreach/send-gate.ts). Stored under this label
// only from the company's own site read (lib/scan/runner.ts copies the crawl's company route), never guessed, never press or support.
// Owner ruling (#2251): a mailbox the site prints for two or more named people and in its footer is such an inbox too.
export const COMPANY_INBOX_LABEL = 'company inbox printed on its own website'
// Owner decision 2026-12-25: a paid lookup (lib/people/paid-work-email.ts, off by default) may supply the named person's own address when
// no page prints it. It counts as their work email under every rule below, and it is always said to come from the lookup, never from a page.
export { PROVIDER_EMAIL_LABEL, PROVIDER_EMAIL_SAID, PROVIDER_EMAIL_SOURCE }
const doctorBound = (local: string, name: string, title?: string | null) => (/^dr\.?\s/i.test(name) || /\b(?:dentist|doctor|dds|dmd|[a-z]*odontist)\b/i.test(title ?? '')) && nameBound(local.replace(/^dr[._-]?/, ''), name)
/** The label a verified discovery email is stored under: name-carrying, or printed beside the name. */
export function discoverEmailLabel(email: string, person: string | null | undefined, title?: string | null): string {
  const local = email.trim().toLowerCase().split('@')[0]
  if (!person || nameBound(local, person) || doctorBound(local, person, title)) return PAGE_PROVEN_EMAIL_LABEL
  return tiedToName(local, person) ? PAGE_BESIDE_NAME_EMAIL_LABEL : PAGE_PROVEN_EMAIL_LABEL
}
type Row = { kind: string; connector?: string; value?: string; source_url?: string | null; label?: string | null; retrieved_at?: number | null; suppressed?: number | null }
const EMAIL = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
function hasValidDiscoveryEmailSource(row: Row): boolean {
  if (row.kind !== 'email' || row.connector !== 'discover'
    || !row.value || !row.source_url || !EMAIL.test(row.value.trim().toLowerCase())) return false
  try {
    const url = new URL(row.source_url)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
  } catch {
    return false
  }
}

export function isPageProvenEmail(row: Row): boolean {
  return (row.label === PAGE_PROVEN_EMAIL_LABEL || row.label === PAGE_BESIDE_NAME_EMAIL_LABEL || row.label === COMPANY_INBOX_LABEL) && hasValidDiscoveryEmailSource(row)
}

export const isProviderEmail = (row: Row): boolean => row.label === PROVIDER_EMAIL_LABEL && row.source_url === PROVIDER_EMAIL_SOURCE && hasValidDiscoveryEmailSource(row)
/** An address a lead can be Ready on: printed on a page, or verified by the paid lookup. */
export const isUsableEmail = (row: Row): boolean => isPageProvenEmail(row) || isProviderEmail(row)

export function discoverContact(l: { source_kind?: string | null; name?: string | null; company_domain?: string | null; enrichments?: Row[] }): DiscoverContact | null {
  if (!isDiscoverLead(l)) return null
  const rows = (l.enrichments ?? []).filter(r => r.connector === 'discover')
  const inboxes = rows.filter(r => r.label === COMPANY_INBOX_LABEL && hasValidDiscoveryEmailSource(r) && emailOnCompanySite(r.value!, r.source_url, l.company_domain))
  const mails = rows.filter(r => (r.label === PAGE_PROVEN_EMAIL_LABEL || r.label === PAGE_BESIDE_NAME_EMAIL_LABEL || r.label === 'published on a public page' || isProviderEmail(r)) && hasValidDiscoveryEmailSource(r))
  const p = rows.find(r => r.kind === 'person' && r.value)
  const li = rows.find(r => r.kind === 'linkedin' && r.value)
  let person: DiscoverContact['person'] = null
  if (p) {
    const i = p.value!.indexOf(', ')
    person = { name: rowName(p.value!), title: i < 0 ? null : p.value!.slice(i + 2).trim() || null, linkedin: li?.value ?? null, source: p.source_url ?? null }
  } else if ((l.name ?? '').trim()) person = { name: l.name!.trim(), title: null, linkedin: li?.value ?? null, source: null }
  // #1250 rule 1: a NAMED person or nobody. A job title stored as the name, or a bare first name, is not a contact by email or LinkedIn;
  // the row says "No buyer named yet" by the same rule (lib/people/lead-person.ts).
  if (person && !isPersonName(person.name)) person = null
  // The contact is the named person's OWN address: not a shared inbox, and carrying their name (dana@, dana.ruiz@, druiz@ ...). Another
  // employee's address stored beside it is not this person's (review of #1596); otherAddress says one was published.
  const own = (r: Row) => {
    if (!person || isGenericInbox(r.value)) return false
    if (r.label === PAGE_BESIDE_NAME_EMAIL_LABEL) return tiedToName(r.value!.trim().split('@')[0], person.name)
    const local = r.value!.trim().toLowerCase().split('@')[0]
    const doctor = /^dr\.?\s/i.test(person.name) || /\b(?:dentist|doctor|dds|dmd|[a-z]*odontist)\b/i.test(person.title ?? '')
    return nameBound(local, person.name) || (doctor && nameBound(local.replace(/^dr[._-]?/, ''), person.name))
  }
  // Owner ruling (#2251): an address the company's own site read keeps as its inbox is the company's, even when it spells this
  // person's name (a mailbox printed for several staff and in the footer) and an earlier save stored it as theirs.
  const companyAddresses = new Set(inboxes.map(r => r.value!.trim().toLowerCase()))
  const named = mails.filter(r => own(r) && !companyAddresses.has(r.value!.trim().toLowerCase()))
  // An address the company prints comes before one a provider supplied.
  const local = named.filter(row => emailOnCompanySite(row.value!, row.source_url, l.company_domain)).sort((a, b) => Number(isProviderEmail(a)) - Number(isProviderEmail(b)))
  const e = local.find(row => isUsableEmail(row) && !personalMailbox(row.value!) && classifyPurpose(row.value!).purpose !== 'non-sales' && positiveMailRoute(discoveryMailbox(l, row.value!)))
    ?? local[0] ?? named[0]
  const sharedInbox = mails.some(r => isGenericInbox(r.value)), otherAddress = mails.some(r => !isGenericInbox(r.value) && !own(r))
  if (e) return { person, email: { address: e.value!.trim().toLowerCase(), source: e.source_url! }, sharedInbox, otherAddress }
  const inbox = inboxes.find(row => !personalMailbox(row.value!) && classifyPurpose(row.value!).purpose !== 'non-sales' && positiveMailRoute(discoveryMailbox(l, row.value!))) ?? inboxes[0]
  if (inbox) return { person, email: { address: inbox.value!.trim().toLowerCase(), source: inbox.source_url! }, sharedInbox: true, otherAddress, companyInbox: true }
  return { person, email: null, sharedInbox, otherAddress }
}
/** A public request post (a person asking for the service): how the run says to answer it, and the post to answer on. */
export function discoverRequestReply(lead:{window_held?:boolean|null;source_kind?:string|null;source_url?:string|null;event_date?:string|null;quarantined_at?:number|null;enrichments?:Row[]|null}):{text:string;post:string|null;posted:string}|null{
 if(lead.window_held||lead.quarantined_at||!isDiscoverLead(lead))return null
 const row=lead.enrichments?.find(e=>e.connector==='discover'&&e.kind==='request_reply'&&!!e.value?.trim())
 if(!row)return null
 const post=row.source_url??lead.source_url??null
 const day=/^\d{4}-\d{2}-\d{2}/.exec(lead.event_date??'')?.[0]
 return {text:row.value!.trim(),post:post&&/^https?:\/\//i.test(post)?post:null,posted:day?'Posted '+day:'Posting date not shown on the post'}
}
// The label a worked-out address is stored under: the format the company's own pages show, applied to this person's name.
export const LIKELY_EMAIL_LABEL = 'likely email, worked out from the address format on the company website - not verified'
// A likely address is at the company's own domain, or at the domain the company's website is a part of (a school at
// secondary.board.example whose staff are @board.example) when a page of that website is where the format was learned. Never at
// any other domain, whatever page it was learned on.
function likelyAtCompany(email: string, sourceUrl: string | null | undefined, companyDomain: string | null | undefined): boolean {
  if (emailOnCompanySite(email, null, companyDomain)) return true
  const site = bare((companyDomain ?? '').trim()), at = bare(email.trim().toLowerCase().split('@').pop() ?? '')
  if (!site || !at || at.split('.').length < 2 || !site.endsWith('.' + at)) return false
  try { const host = bare(new URL(sourceUrl ?? '').hostname); return host === site || host.endsWith('.' + site) } catch { return false }
}
/** An inferred address is display-only, never an email recipient or READY proof. */
// A company inbox beside it is no contact (#2606), so the person's likely address is still shown when only the inbox is published.
export function discoverLikelyEmail(lead:Parameters<typeof discoverContact>[0]&{quarantined_at?:number|null}):{address:string;label:string}|null{
 const contact=lead.quarantined_at||!isDiscoverLead(lead)?null:discoverContact(lead)
 if(!contact||(contact.email&&!contact.companyInbox))return null
 const person=contact.person
 if(!person?.name)return null
 const row=lead.enrichments?.find(e=>e.connector==='discover'&&e.kind==='likely_email'&&e.value&&EMAIL.test(e.value.trim().toLowerCase())&&!isGenericInbox(e.value)&&likelyAtCompany(e.value,e.source_url,lead.company_domain)&&nameBound(e.value.trim().toLowerCase().split('@')[0],person.name))
 return row?.value?{address:row.value.trim(),label:'Likely email — not verified'}:null
}
// The address is PUBLISHED BY THE COMPANY: the page that prints it is on the lead's own website (the site or a subdomain of it).
// A mailbox on the company's domain is not enough: the same address copied onto a directory or a data site is someone else's
// publication, and nothing shows the company put it there (review of #1574).
const bare = (h: string) => h.toLowerCase().replace(/^www\./, '')
// The website a discovery lead carries, as a bare host name: the value the run stored on the lead (company_domain), which Details and
// the Website link show. null when none is stored or the stored value is not a host name. Identified by the search; nothing here says
// the site is the company's own.
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
export const discoverSite = (domain: string | null | undefined): string | null => { const h = bare((domain ?? '').trim()); return HOST.test(h) ? h : null }
// Owner decision 2026-11-23 (after Quest's staging rerun): the named person's own address AT THE COMPANY'S OWN DOMAIN is the company's
// mailbox and counts wherever it was found (a job board, a press release); the card shows the page it was found on. An address at any
// other domain counts only when the company's own website prints it. This replaces the review-of-#1574 rule that a company-domain
// address found only on another site was refused. Whether the address is the PERSON's is discoverContact's rule, above.
export function emailOnCompanySite(email: string, sourceUrl: string | null | undefined, companyDomain: string | null | undefined): boolean {
  const site = bare((companyDomain ?? '').trim())
  if (!site || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(site)) return false
  const under = (h: string) => h === site || h.endsWith(`.${site}`)
  if (!email.includes('@')) return false
  if (under(bare(email.trim().toLowerCase().split('@').pop() ?? ''))) return true
  try { const u = new URL(sourceUrl ?? ''); return (u.protocol === 'https:' || u.protocol === 'http:') && under(bare(u.hostname)) } catch { return false }
}
// A signal older than this is history, not a reason to write now: the lead keeps its card and its proof, and it is not ready (#1578).
// The age is the one reason-age limit (lib/discover/reason-dates.ts reasonLimitDays): the server's setting, or in the browser the value
// the lead carries.
export const signalStale = (eventDate: string | null | undefined, now: Date = new Date(), maxAgeDays: number = reasonLimitDays()): boolean => {
  const t = Date.parse(`${(eventDate ?? '').slice(0, 10)}T00:00:00Z`)
  // whole calendar days (UTC), so a signal dated exactly the limit ago is still usable all through that day
  return Number.isFinite(t) && Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - t > maxAgeDays * 86_400_000
}
// Owner decision 2026-12-13 (#2198), per docs/SPEC.md (an email is "based on a real, dated reason"): Ready needs a date. A buyer stays
// in Research until a dated reason is found: no date, a date only the search index gives, a date older than the reason-age limit, or a
// date in the future each hold the lead. This is THE date rule: the card and every count read it through discoverProofHold, and the
// draft and approve gates read it through currentnessHeld (lib/outreach/currentness.ts), so Ready, draftable and approvable agree.
// A date the proof check found and dropped as too old or as a future date is said as that, never as a page with no date.
const DAY_MS = 86_400_000
// Quest for the owner, 2026-12-14: a company the qualify step graded MATCH at 80 or more (lib/search/buyer-research-agent.ts, stored as
// the lead's 'qualification' enrichment, "MATCH 85/100: <quote>") is Ready without a dated reason, labeled "profile fit" and ranked below
// dated leads. Only the date rule is lifted: a date in the future is still not trusted, and every other hold, the fit grade, the specific
// reason and the contact rules stay as they are. The row form (qualification) is what the server's own reads select beside the lead.
export const PROFILE_FIT_BAR = 80
export const PROFILE_FIT_LABEL = 'Ready - profile fit'
type QualifiedLead = { qualification?: string | null; enrichments?: ReadonlyArray<{ connector?: string | null; kind?: string | null; value?: string | null }> | null }
export function profileFitScore(l: QualifiedLead): number | null {
  const values = [l.qualification, ...(l.enrichments ?? []).filter(r => r.connector === 'discover' && r.kind === 'qualification').map(r => r.value)]
  let best: number | null = null
  for (const v of values) {
    const m = /^MATCH (\d{1,3})\/100\b/.exec((v ?? '').trim())
    const score = m ? Number(m[1]) : NaN
    if (Number.isInteger(score) && score <= 100 && (best === null || score > best)) best = score
  }
  return best
}
const profileFit = (l: QualifiedLead): boolean => (profileFitScore(l) ?? -1) >= PROFILE_FIT_BAR
// #1926, lead decision of 2026-12-23: the research verdict decides whether a public body is a buyer. A discovery lead whose name or
// site shows a public body (lib/non-buyer.ts) is still not a fit unless the qualify step graded it MATCH 80 or more, or its own
// search's offer or request asks for that kind of body. The card, every count, Home and the draft (lib/outreach/service.ts
// createDraftInner) read this one answer, as public_body_held, so a lead that cannot get a draft is never called Ready.
export type PublicBodySearch = { query?: string | null; offer?: string | null; seller?: string | null }
export function discoverPublicBodyHeld(l: QualifiedLead & { company?: string | null; company_domain?: string | null; source_kind?: string | null }, search: PublicBodySearch): boolean {
  if (l.source_kind !== 'discover' || !l.company) return false
  const offer = search.offer || search.seller || null
  if (!isPublicSectorBody({ company: l.company, domain: l.company_domain, offer }).nonBuyer || profileFit(l)) return false
  return !asksForPublicBody(search.query, l.company) && !asksForPublicBody(offer, l.company)
}
// event_missing (#1592): the search asked for a company event and no source proves one for this lead (lib/discover/requested-event.ts).
type DatedLead = { window_held?: boolean | null; event_missing?: boolean | null; event_date?: string | null; timing_note?: string | null; reason_max_age_days?: number | null } & QualifiedLead
export function discoverWindowCause(l: DatedLead, now: Date = new Date()): 'undated' | 'older' {
  if (l.event_missing || !hasDiscoveryEventDate(l)) return 'undated'
  const status = windowStatus(l.event_date, REASON_MAX_AGE_DAYS_DEFAULT, now)
  return status === 'invalid' || status === 'future' ? 'undated' : 'older'
}
export const NO_EVENT_FOUND = 'No event found. You asked for companies with a specific event, and no source dazl read proves one with its date. Research only.'
export function discoverDateHold(l: DatedLead, now: Date = new Date()): string | null {
  // An explicit time window is a requirement, even for an excellent profile match.
  if (l.window_held) {
    if (l.event_missing) return NO_EVENT_FOUND
    if (discoverWindowCause(l, now) === 'undated') return 'We found no usable event date within your time window. Research only.'
    return `We couldn’t verify that the event dated ${l.event_date} falls within your time window. Research only.`
  }
  const held = reasonDateHold(l, now)
  return held && profileFit(l) && !futureDated(l, now) ? null : held
}
/** Ready only because the qualify step graded the company a profile fit: no dated reason stands behind it. */
export const discoverProfileFit = (l: DatedLead, now: Date = new Date()): boolean => reasonDateHold(l, now) !== null && discoverDateHold(l, now) === null
function futureDated(l: DatedLead, now: Date): boolean {
  const t = Date.parse(`${(l.event_date ?? '').slice(0, 10)}T00:00:00Z`)
  return Number.isFinite(t) && t > Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) && reasonStale(Math.round((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - t) / DAY_MS), reasonLimitDays(l.reason_max_age_days))
}
function reasonDateHold(l: DatedLead, now: Date): string | null {
  if (!l.event_date) return reasonStaleHold(l.timing_note) ?? 'The signal has no date, so its timing is unknown. Open the proof to check it.'
  if (!hasDiscoveryEventDate(l)) return 'The event date is unconfirmed. Research only.'
  const limit = reasonLimitDays(l.reason_max_age_days)
  const day = l.event_date.slice(0, 10), t = Date.parse(`${day}T00:00:00Z`)
  const age = Number.isFinite(t) ? Math.round((Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - t) / DAY_MS) : null
  if (age === null) return 'The event date is unconfirmed. Research only.'
  if (age < 0 && reasonStale(age, limit)) return `The signal is dated ${day}, which is in the future, so the date is not trusted. Open the proof to check it.`
  if (signalStale(l.event_date, now, limit)) return `The signal is more than ${limit === REASON_MAX_AGE_DAYS_DEFAULT ? 'a year' : `${limit} days`} old. It stays here as background; it is not a reason to write now.`
  return null
}
// What holds a discovery lead whatever its contact: rejected, a required check, an unconfirmed proof page, no dated reason (above),
// not graded a fit, no specific reason.
// One list, read by Approve (email) and by the LinkedIn route below.
type ProofLead = Parameters<typeof eventDayVerified>[0] & { public_body_held?: boolean | null; qualification?: string | null; timing_note?: string | null; quarantined_at?: number | null; window_held?: boolean | null; event_missing?: boolean | null; gate_held?: boolean | null; review_reason?: string | null; human_confirmed_from?: string | null; event_date?: string | null; fit?: number | null; intent?: number | null; reason_max_age_days?: number | null; why?: string | null; fit_rationale?: string | null; icp_match?: string | null; signal?: string | null; source_url?: string | null }
// A missing assessment and a negative assessment both block outreach, but only the latter ruled the company out.
export function discoverQualificationHold(l: ProofLead): 'ungraded' | 'unfit' | 'no_reason' | null {
  if (l.fit == null) return 'ungraded'
  if (l.fit < 2) return 'unfit'
  const reason = [l.fit_rationale, l.why, l.icp_match, l.signal].find(s => typeof s === 'string' && s.trim().length >= 20 && !/[{}\[\]]/.test(s))
  return reason ? null : 'no_reason'
}
// Holds that still apply after confirmLeadReview moves review_reason to human_confirmed_from.
// Check them first so the card never promises that a source check can lift another hold.
function persistentProofHold(l: ProofLead, now: Date): string | null {
  if (l.quarantined_at) return 'Rejected. Undo to use it again.'
  if (l.gate_held) return 'A required check has not passed. Research only.'
  if (l.review_reason === 'public_sector_non_buyer' || l.human_confirmed_from === 'public_sector_non_buyer' || l.public_body_held) return 'Not a fit for this offer. The organization is a public-sector body.'
  const confirmedHold = uncheckableCause(l.human_confirmed_from) ?? uncheckableCause(l.review_reason)
  if (confirmedHold) return `Research only: ${CAUSE_TEXT[confirmedHold]}.`
  // Ready needs a date (owner decision 2026-12-13, #2198; reverses that part of 4fb339bc). The fit grade and the specific reason
  // below are kept from 4fb339bc.
  const dateHold = discoverDateHold(l, now)
  if (dateHold) return dateHold
  const cause = discoverQualificationHold(l)
  if (!cause) return null
  const message = CAUSE_TEXT[cause]
  return message.charAt(0).toUpperCase() + message.slice(1) + '.'
}
export function discoverProofHold(l: ProofLead, now: Date = new Date()): string | null {
  const remaining = persistentProofHold(l, now)
  if (remaining && l.review_reason === CONDITION_CONTRADICTED && !l.quarantined_at && !l.gate_held) {
    return `The evidence appears to contradict a condition in your request. ${remaining}`
  }
  if (remaining) return remaining
  if (l.review_reason === 'source_review_required' && eventDayVerified(l, { now })) {
    return 'The signal date is verified, but the rest of the proof still needs checking. Open the cited source under Needs your review.'
  }
  if (l.review_reason === CONDITION_CONTRADICTED) return 'The evidence appears to contradict a condition in your request. Check the source under Needs your review first.'
  if (l.review_reason) return 'dazl could not confirm this lead\'s proof page. Check the source under Needs your review first.'
  return null
}
// A named buyer’s LinkedIn profile can be offered for manual outreach when no personal email is published. The user sends the first message on LinkedIn themselves; dazl opens the profile and automates nothing.
// Null unless every proof rule passes, a person is named, and the stored link is a person's profile (/in/<name>), never a company page.
const PROFILE = /^https?:\/\/(?:[a-z0-9-]+\.)?linkedin\.com\/in\/[^/?#]{2,}\/?(?:[?#].*)?$/i
export function discoverLinkedIn(l: ProofLead & { source_kind?: string | null; name?: string | null; enrichments?: Row[] }): { name: string; profile: string } | null {
  if (!isDiscoverLead(l) || discoverProofHold(l)) return null
  const p = discoverContact(l)?.person
  return p?.name && p.linkedin && PROFILE.test(p.linkedin.trim()) ? { name: p.name, profile: p.linkedin.trim() } : null
}
// A calendar day cannot establish a missing claim. Keep rejection and other hard holds ahead of this explanation.
const missingSignal = (l: ProofLead) => (!l.window_held || !!l.event_missing) && l.review_reason === 'quote_unconfirmed' && !l.quarantined_at && !l.gate_held && !l.human_confirmed_from
const missingSignalReason = 'The proof page does not confirm the claimed signal'
// Whether a person can approve a discovery lead (a draft email for them to review; nothing is sent), and if not, the one thing to do.
// Same rules as the send gate's discovery drafting checkpoint (lib/outreach/send-gate.ts, draft.discover). The inbox-purpose and deliverability rules are applied by the caller
// (lib/scan/lead-card.ts), which already has them.
export function discoverApprove(l: ProofLead & { company_domain?: string | null; source_kind?: string | null; name?: string | null; enrichments?: Row[]; recipient_refused?: string | null }, now: Date = new Date()): { ok: true } | { ok: false; reason: string } {
  const held = discoverProofHold(l, now)
  if (held && missingSignal(l)) return { ok: false, reason: missingSignalReason + '. Find a dated source that confirms it.' }
  if (held) return { ok: false, reason: held }
  // A person who asked in a public post is answered on that post: there is no mailbox to approve, and none is missing.
  if (discoverRequestReply(l as Parameters<typeof discoverRequestReply>[0])) return { ok: false, reason: 'Reply on the post. This person asked publicly; open the post to answer them.' }
  const c = discoverContact(l)
  if (!c?.email && c?.otherAddress) return { ok: false, reason: `The published address does not carry this person's name, so it is not known to be theirs.${c.person?.linkedin ? ' Reach them through their LinkedIn profile.' : ''}` }
  if ((!c?.email && c?.sharedInbox) || (c?.companyInbox && !discoverOwnerInbox(l))) return { ok: false, reason: `Only a shared inbox (such as info@ or sales@) is published for this lead, and that is not a contact.${c.person?.linkedin ? ' Reach them through their LinkedIn profile.' : ''}` }
  if (!c?.email) return { ok: false, reason: c?.person?.linkedin ? 'No email address is published for this lead. Reach them through their LinkedIn profile.' : 'No email address is published for this lead yet.' }
  if (!emailOnCompanySite(c.email.address, c.email.source, l.company_domain)) return { ok: false, reason: 'The address is not at the company\'s own domain and was not found on the company\'s own website, only on another site.' }
  // the server's own verdict on the address (lib/outreach/service.ts discoverRecipientRefusal), sent with the lead: a personal mailbox
  // (a free webmail address, even one the company's site prints) or an address on the workspace's do-not-contact list
  if (l.recipient_refused === 'test_tenant_recipient') return { ok: false, reason: 'This test workspace can only contact its approved test inbox.' }
  if (l.recipient_refused === 'personal_email') return { ok: false, reason: 'The published address is a personal mailbox (free webmail), not a company address.' }
  // the check itself could not be read: not a refusal of the address, and not a pass
  if (l.recipient_refused === 'unreadable') return { ok: false, reason: 'dazl could not check this address just now, so Approve stays off. Reload the page to try again.' }
  if (l.recipient_refused) return { ok: false, reason: 'This address is on your do-not-contact list.' }
  return { ok: true }
}

// The ONE state of a discovery lead (#1238, #684, #1062): every page that counts or labels leads (Home, the Leads header and past scans,
// Campaigns and a campaign's page, the checked list) asks this, so the same lead is called the same thing everywhere. Built from the four
// functions above and nothing else:
//   rejected        the user rejected it
//   review          its proof page is not confirmed: the user can check it under Needs your review
//   research        something no check by the user can lift holds it (no date, not graded a fit, a required check)
//   ready_email     an eligible published work address has known mail routing or exact acceptance
//   ready_linkedin  the buyer's own LinkedIn profile is a manual route, not a Ready email
//   no_contact      no confirmed work mailbox or manual action in the state
// Draft authorization is separate from the Ready count.
// stored_intent: the grade as saved. GET /api/leads replaces `intent` with a display value and keeps the saved one here; the saved one
// is what the draft check reads (lib/outreach/service.ts), so it is the one used when both are present.
//   ready_request   a public request that says how to answer it: the person is reached on their own post
export type DiscoverState = 'rejected' | 'review' | 'research' | 'ready_email' | 'ready_linkedin' | 'ready_request' | 'no_contact'
export type DiscoverStateLead = Parameters<typeof discoverApprove>[0] & {
  stored_intent?: number | null
}
const asSaved = (l: DiscoverStateLead): DiscoverStateLead => l.stored_intent !== undefined ? { ...l, intent: l.stored_intent } : l
// Owner decision 2026-12-12 (replaces the earlier one the same day): a contact whose buying role no source confirms does not
// count as ready. The lead's state is no_contact and it is listed in its own bucket, "Contact found, role unconfirmed"
// (discoverRoleUnconfirmed below), with the way that person can be reached.
export function discoverState(lead: DiscoverStateLead): DiscoverState {
  return stateFor(lead, 'positive')
}
// Owner decision 2026-12-23: a running scan decides whether to ask its second search round and when to stop researching a company
// list (lib/search/hermes-search.ts, both through readYield), but it saves mail routing only once it is done
// (lib/people/published-mail-routing.ts). For those running-scan stops alone, an address with no saved routing row counts as Ready;
// a saved result that is not positive still does not. Every count a person sees reads discoverState.
export function discoverStateBeforeRouting(lead: DiscoverStateLead): DiscoverState {
  return stateFor(lead, 'positive_or_unsaved')
}
function stateFor(lead: DiscoverStateLead, routing: RoutingRule): DiscoverState {
  const s = stateWith(lead, routing)
  return (s === 'ready_email' || s === 'ready_linkedin') && notTheBuyer(lead) ? 'no_contact' : s
}
export const ROLE_UNCONFIRMED_LABEL = 'Contact found, role unconfirmed'
// Owner decision 2026-12-12: an assistant, executive or personal assistant, or receptionist is a way in, not the person who buys.
export const GATEKEEPER_LABEL = 'Contact found, an assistant - not the buyer'
export const gatekeeperTitle = (title: string | null | undefined): boolean =>
  /\b(?:assistant to|executive assistant|personal assistant|administrative assistant|office assistant|receptionist|front desk)\b|^(?:ea|pa)(?:\s+to\b|$)/i.test((title ?? '').trim())
const notTheBuyer = (lead: DiscoverStateLead): boolean => roleNotConfirmed(lead.enrichments) || gatekeeperTitle(discoverContact(lead)?.person?.title)
export const discoverNotTheBuyer = notTheBuyer
// Lead ruling 2026-12-25 (#2704, narrowing #2606): when the company's own site prints only a shared inbox and the search names the
// owner - a person with a printed title whose buying role is confirmed, never an assistant - a person may approve, write and send to
// that inbox, and the card says "shared inbox"; an automatic sender never does (lib/outreach/send-gate.ts). Owner, the same day: such
// an inbox is not a lead's contact, so the lead is not Ready (stateWith) and says it has no confirmed work email.
// "Only" holds when no other non-shared address was published (otherAddress). The rule reads the stored rows, never a place or industry.
export const SHARED_INBOX_LABEL = 'shared inbox'
export function discoverOwnerInbox(lead: Parameters<typeof discoverContact>[0]): string | null {
  const c = discoverContact(lead)
  if (!c?.companyInbox || !c.email || !c.person?.title || c.otherAddress) return null
  return roleNotConfirmed(lead.enrichments) || gatekeeperTitle(c.person.title) ? null : c.email.address
}
/** The route to a contact who is not a confirmed buyer (role unconfirmed, or an assistant): its own bucket, never a ready lead. */
export function discoverRoleUnconfirmed(lead: DiscoverStateLead): 'email' | 'linkedin' | null {
  if (!notTheBuyer(lead)) return null
  const s = stateWith(lead, 'not_refused')
  return s === 'ready_email' ? 'email' : s === 'ready_linkedin' ? 'linkedin' : null
}
/** The words for that bucket on one lead: which of the two it is. */
export const notBuyerLabel = (lead: DiscoverStateLead): string => gatekeeperTitle(discoverContact(lead)?.person?.title) ? GATEKEEPER_LABEL : ROLE_UNCONFIRMED_LABEL
// What ready_email asks of the address's saved mail routing: a positive result, anything but a refusal (the role-unconfirmed
// bucket), or a positive result or no routing row at all for the address or its domain (discoverStateBeforeRouting).
type RoutingRule = 'positive' | 'not_refused' | 'positive_or_unsaved'
function stateWith(lead: DiscoverStateLead, routing: RoutingRule): DiscoverState {
  const l = asSaved(lead)
  if (l.quarantined_at) return 'rejected'
  if (persistentProofHold(l, new Date())) return 'research'
  if (l.review_reason) return 'review'
  if (discoverRequestReply(l)) return 'ready_request'
  const contact = discoverContact(l)
  const address = contact?.email?.address
  if (address && contact.person && !contact.companyInbox && !personalMailbox(address) && discoverApprove(l).ok && classifyPurpose(address).purpose !== 'non-sales') {
    const proof = l.enrichments?.filter(row => row.value?.trim().toLowerCase() === address && isUsableEmail(row)) ?? []
    const verdict = discoveryMailbox(l, address)
    const routed = routing === 'not_refused' ? verdict !== 'refused'
      : positiveMailRoute(verdict) || (routing === 'positive_or_unsaved' && verdict === 'unconfirmed' && !routingSaved(l, address))
        || (proof.length > 0 && proof.every(isProviderEmail) && lookupCatchAll(l, address))
    if (proof.length && !proof.some(row => row.suppressed === 1) && routed) return 'ready_email'
  }
  return (contact?.person?.title || roleNotConfirmed(l.enrichments)) && discoverLinkedIn(l) ? 'ready_linkedin' : 'no_contact'
}

const deliverabilityRows = (lead: { enrichments?: Row[] }) =>
  (lead.enrichments ?? []).flatMap(row => row.value && row.kind === 'deliverability' ? [{ ...row, value: row.value }] : [])
function discoveryMailbox(lead: { enrichments?: Row[] }, address: string) {
  return mailboxReadiness(address, deliverabilityRows(lead))
}
// Owner's rule for the lookup (2026-12-25): an address it found is Ready even when dazl's own mailbox check recorded its domain as
// catch-all (accepting any address), and the card flags it. Only a person's own click sends to it (lib/outreach/service.ts).
const lookupCatchAll = (lead: { enrichments?: Row[] }, address: string) => recordedDeliverability(address, deliverabilityRows(lead))?.verdict === 'catch_all'
/** The card's address when only the paid lookup supplied it, and whether its domain is catch-all; null for any other address. */
export function discoverProviderEmail(lead: Parameters<typeof discoverContact>[0]): { address: string; catchAll: boolean } | null {
  const address = discoverContact(lead)?.email?.address
  const rows = (lead.enrichments ?? []).filter(r => r.value?.trim().toLowerCase() === address)
  if (!address || !rows.some(isProviderEmail) || rows.some(isPageProvenEmail)) return null
  return { address, catchAll: lookupCatchAll(lead, address) }
}
/** What the card says beside such an address. */
export function discoverProviderNote(lead: Parameters<typeof discoverContact>[0]): string | null {
  const found = discoverProviderEmail(lead)
  return found ? (found.catchAll ? `${PROVIDER_EMAIL_SAID}; ${PROVIDER_CATCH_ALL_SAID}` : PROVIDER_EMAIL_SAID) : null
}
// Any stored row, even one mailboxReadiness ignores (an acceptance with no check time), means a check ran: never "not saved yet".
const routingSaved = (lead: { enrichments?: Row[] }, address: string) => deliverabilityRows(lead).some(row => {
  const key = row.value.trim().toLowerCase().split('|')[0]
  return key === address || key === `@${address.split('@')[1]}`
})
// A person accepted without a printed role (an own-name email on the company's site, or a LinkedIn result that names them and
// the company as employer): a contact, said plainly to be one whose role is not confirmed.
export const ROLE_NOT_CONFIRMED = 'contact found, role not confirmed'
const roleNotConfirmed = (rows: ReadonlyArray<{ connector?: string | null; kind?: string | null; label?: string | null }> | null | undefined): boolean =>
  !!rows?.some(r => r.connector === 'discover' && r.kind === 'person' && r.label === ROLE_NOT_CONFIRMED)
// A company shown before its contact research (lib/scan/runner.ts streamDiscoveryLeadProgress): no contact has been looked for
// yet, which is not the same as none found. The research result replaces the marker.
export const STILL_RESEARCHING = 'Still researching this company'
export const STILL_RESEARCHING_LINE = 'Still researching - no contact looked for yet'
export const stillResearching = (rows: ReadonlyArray<{ connector?: string | null; kind?: string | null; value?: string | null }> | null | undefined): boolean =>
  !!rows?.some(r => r.connector === 'discover' && r.kind === 'contact_research' && r.value === STILL_RESEARCHING)
// A derived address is displayed separately from the verified work mailbox count.
export const LIKELY_READY_LABEL = 'Likely email (not verified)'
export function discoverLikelyReady(lead: DiscoverStateLead): boolean {
  return discoverState(lead) === 'no_contact' && !discoverRoleUnconfirmed(lead) && !!discoverLikelyEmail(lead as Parameters<typeof discoverLikelyEmail>[0])
}
// The words for one lead's state, the same on every page that labels a lead.
export const DISCOVER_STATE_LABEL: Record<DiscoverState, string> = { rejected: 'Rejected', review: 'Needs your review', research: 'Research only - checking the source cannot make it ready',
  ready_email: 'Ready - approve it to draft an email', ready_linkedin: 'Message them on LinkedIn', ready_request: 'Reply to their request', no_contact: 'No confirmed work email' }
export const discoverReady = (s: DiscoverState): boolean => s === 'ready_email'
/** A verified LinkedIn buyer is reachable manually, not a verified email recipient. */
export function discoverContactChannel(lead: DiscoverStateLead): 'email' | 'linkedin' | null {
  if (lead.quarantined_at) return null
  if (discoverState(lead)==='ready_email') return 'email'
  return discoverLinkedIn(lead) ? 'linkedin' : null
}
// HOT is a READY buyer whose event day is also machine-proven (event_date_proof: a typed posting or page-bound date, never in the
// future) and, for a new decision-maker, under 90 days old; never a substitute for buyer/contact checks. READY needs a dated reason
// too (#2198), so the date checks here repeat READY's; what still sets HOT apart is that proof and the shorter new-role window.
export function discoverHeat(lead: DiscoverStateLead, now: Date = new Date()): 'HOT' | 'READY' | null {
  if (!discoverReady(discoverState(lead))) return null
  return hasDiscoveryEventDate(lead) && eventDayVerified(lead, { now }) && hotSignalWithinWindow(hotSignalKind(lead.signal ?? ''),lead.event_date,now) && !signalStale(lead.event_date, now, reasonLimitDays(lead.reason_max_age_days)) ? 'HOT' : 'READY'
}
export function discoverHotSignal(lead: DiscoverStateLead) {
 const kind=hotSignalKind(lead.signal ?? '')
 if (!kind || discoverHeat(lead)!=='HOT' || !lead.event_date || !lead.source_url) return null
 try { const u=new URL(lead.source_url); if (!['https:','http:'].includes(u.protocol)||u.username||u.password) return null } catch { return null }
 return {kind,label:HOT_SIGNAL_LABEL[kind],date:lead.event_date,source_url:lead.source_url}
}
// HOT, then READY, then public requests (explicit demand, answered on the post), then everything else.
// A profile fit (Ready with no dated reason, above) comes after every dated Ready lead and after public requests.
export const discoverHeatRank = (lead: DiscoverStateLead): number => { const heat = discoverHeat(lead); return heat === 'HOT' ? 0 : heat === 'READY' ? (discoverProfileFit(lead) ? 1.75 : 1) : discoverRequestReply(lead as Parameters<typeof discoverRequestReply>[0]) ? 1.5 : 2 }
// Why a lead that is not ready is not, in the short words the Home tile and the checked list group by; null when it is ready.
export function discoverNotReady(lead: DiscoverStateLead): string | null {
  const s = discoverState(lead)
  if (discoverReady(s)) return null
  if (s === 'rejected') return 'rejected'
  if (missingSignal(lead)) return missingSignalReason.toLowerCase()
  if (s === 'review') return 'needs your review'
  if (s === 'ready_request') return 'reply on the public post'
  if (s === 'no_contact' || s === 'ready_linkedin') {
    const contact = discoverContact(lead)
    if (s === 'no_contact' && stillResearching(lead.enrichments)) return 'still being researched'
    // A shared inbox never makes the lead Ready (stateWith), so its mailbox check is not what is missing; the trace's reason
    // (lib/evals/lead-readiness.ts notReadyCode) skips it the same way.
    if (contact?.email && !contact.companyInbox) {
      const verdict = discoveryMailbox(lead, contact.email.address)
      if (verdict === 'refused') return EMAIL_CANNOT_RECEIVE_MAIL
      if (verdict === 'unconfirmed') return WORK_EMAIL_UNCONFIRMED
    }
    if (s === 'ready_linkedin') return 'LinkedIn only'
    return contact?.email || contact?.sharedInbox || contact?.otherAddress ? NO_CONFIRMED_WORK_EMAIL : 'no contact found yet'
  }
  const first = (discoverProofHold(asSaved(lead)) ?? '').split('. ')[0].replace(/\.$/, '')
  return first.charAt(0).toLowerCase() + first.slice(1)
}
// The counts every page shows for a search's discovery leads, and the one sentence that says them.
export interface DiscoverCounts { found: number; ready: number; ready_email: number; ready_linkedin: number; ready_request: number; no_contact: number; review: number; research: number; rejected: number }
export function discoverCounts(states: Iterable<DiscoverState>): DiscoverCounts {
  const c: DiscoverCounts = { found: 0, ready: 0, ready_email: 0, ready_linkedin: 0, ready_request: 0, no_contact: 0, review: 0, research: 0, rejected: 0 }
  for (const s of states) { c.found++; c[s]++ }
  c.ready = c.ready_email
  return c
}
export function discoverCountParts(c: DiscoverCounts): string[] {
  return [`${c.ready} ready by work email`, ...(c.ready_linkedin ? [`${c.ready_linkedin} on LinkedIn`] : []),
    ...(c.ready_request ? [`${c.ready_request} to answer on their public post`] : []), `${c.no_contact} with ${NO_CONFIRMED_WORK_EMAIL}`,
    `${c.review} need${c.review === 1 ? 's' : ''} your review`, `${c.research} research only`, `${c.rejected} rejected`]
}
export const discoverCountsLine = (c: DiscoverCounts): string => `${c.found} lead${c.found === 1 ? '' : 's'} found: ${discoverCountParts(c).join(', ')}`
// What Details says about the contact when the named person's own LinkedIn profile is stored and no address of theirs is published
// (#1579: it said "No published contact stored" beside that profile). About the contact only, so the proof rules do not decide it.
// Null when the lead is not from the discovery lane, has their own address, names nobody, or the stored link is not a person's profile.
export function discoverContactNote(l: { source_kind?: string | null; name?: string | null; enrichments?: Row[] }): string | null {
  const c = discoverContact(l)
  if (!c || c.email || !c.person?.name || !c.person.linkedin || !PROFILE.test(c.person.linkedin.trim())) return null
  return `${c.person.name}'s LinkedIn profile is known. No personal work email is published for them.`
}
