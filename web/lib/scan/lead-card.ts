// The compact lead card on Leads: company, contact, one line on why it fits, source + date, Write a message / Reject.
// Reads stored fields only; nothing is inferred.
// "Write a message" creates a draft for review (POST /api/outreach), which never sends or approves (#2611); createDraft
// re-checks every gate on the server. approveState mirrors the conditions under which the existing "Draft email" button
// appears, plus the window and timing holds, so the card never offers an action the server would refuse for those reasons.
import { discoverApprove, discoverContact, discoverLinkedIn, discoverProviderNote, isDiscoverLead, SHARED_INBOX_LABEL } from '../discover/card.ts'
import { contactIdentity, opportunityCard, type CardLead } from './opportunity.ts'
import { classifyPurpose, pickCrawledEmail, publishedContact, publishedEmail, type PublishedEmailLead } from '../outreach/published-email.ts'
import { contextRestriction, readContextLabel } from '../outreach/contact-context.ts'
import { domainReviewFor } from '../outreach/domain-review-view.ts'
import { evidenceStateOf } from '../outreach/evidence-state.ts'
import { contactRoute, deliverabilityBlocked, type ContactRoute } from '../outreach/contact-route.ts'
import { displayedCompanyPhones } from './displayed-company-phones.ts'
import { titleMatches } from '../people/rank.ts'
import { reasonStaleDay } from '../discover/reason-dates.ts'

export type ApproveState = { ok: true } | { ok: false; reason: string }

export interface LeadCardSummary {
  company: string
  contact: string | null
  // #1037: the contact line WITHOUT any person the opportunity card synthesized (published email / the lead's own contact only).
  // Leads shows this when `leadPerson` rejected that person, so a rejected person never reappears as a contact line.
  contactNoPerson: string | null
  // Display only. A main line is never a personal number or a drafting route.
  mainLineOnly?: boolean
  // Shown beside the contact, how far it is established. `confirmed` is true only for the cited
  // page, the company's own page, or the user's own website check, with no restricted inbox or quarantine.
  contactStatus: { confirmed: boolean; text: string } | null
  // #384: where the contact was published, whether mail would arrive, and whether it reaches the named person - three
  // separate lines, never folded into contactStatus or one "verified" mark. Null when no contact route is stored.
  route: ContactRoute | null
  why: string
  // The timing status shown under a fit rationale (#377): the rationale says why the company fits, this says whether
  // NOW is proven. null when the card has no separate fit rationale (why is then the stored line itself).
  timing: string | null
  sourceUrl: string
  sourceHost: string
  date: string
  approve: ApproveState
  // The person's own LinkedIn profile, when the lead is ready to be reached there (lib/discover/card.ts discoverLinkedIn); null otherwise.
  linkedin: { name: string; profile: string } | null
}

// #2610: the period of a title, company, address or month word (Dr. Lee, Group Inc. (Ohio), St. Catharines, Dec. 10,
// owner—Dr. Lee), of an initial or a dotted degree (J. Lee, D.D.S.), or one followed by a lowercase word (approx. three)
// does not end the sentence. A lone capital also reads as an initial, so "a Series A. It" runs on to the next sentence
// end: a longer line, never a cut one.
const NOT_SENTENCE_END = /(?:^|[\s(\["'“‘—–/-])(?:dr|mr|mrs|ms|mx|prof|rev|sr|jr|st|mt|ft|ave|blvd|rd|inc|ltd|corp|co|bros|llc|plc|dept|no|vs|etc|approx|est|ste|hwy|univ|gov|sen|capt|lt|col|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|ph\.d|[a-z](?:\.[a-z])*)\.$/i
const WHY_MAX = 220
// A line over the cap ends on its last whole word with an ellipsis, never mid-word.
const clipWords = (t: string) => t.length <= WHY_MAX ? t : `${t.slice(0, WHY_MAX + 1).replace(/\s+\S*$/, '').replace(/[\s,;:–—-]+$/, '')}…`
const firstSentence = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim()
  for (const m of t.matchAll(/[.!?](?= |$)/g)) {
    const end = m.index + 1
    if (m.index < 20) continue
    if (m[0] === '.' && (NOT_SENTENCE_END.test(t.slice(0, end)) || /^ \p{Ll}/u.test(t.slice(end)))) continue
    return clipWords(t.slice(0, end))
  }
  return clipWords(t)
}

export function approveState(l: CardLead): ApproveState {
  // a discovery-lane lead: approvable when its proof was confirmed and a public page prints an email for it
  if (isDiscoverLead(l as { source_kind?: string | null })) {
    const a = discoverApprove(l as never)
    // a press, support or privacy inbox keeps its own wording, as before the contact became the named person's own address
    if (!a.ok && a.reason.startsWith('The published address does not carry') && (l.enrichments ?? []).some(e => (e as { connector?: string }).connector === 'discover' && e.kind === 'email' && classifyPurpose(String((e as { value?: string }).value ?? '').trim().toLowerCase()).purpose === 'non-sales'))
      return { ok: false, reason: 'The published address is a press, support or privacy inbox, not a sales contact.' }
    const to = a.ok ? discoverContact(l as never)?.email?.address ?? '' : ''
    if (a.ok && classifyPurpose(to).purpose === 'non-sales') return { ok: false, reason: 'The published address is a press, support or privacy inbox, not a sales contact.' }
    if (a.ok && deliverabilityBlocked(to, l.enrichments ?? [])) return { ok: false, reason: 'This address cannot receive mail (invalid domain or a failed mailbox check).' }
    return a
  }
  if (l.quarantined_at) return { ok: false, reason: 'Rejected. Undo to use it again.' }
  // #1062: before the review reason - confirming the source cannot release a required check that has not passed.
  if (l.gate_held) return { ok: false, reason: 'A required check (the sales-hiring proof) has not passed. Research only: checking the source cannot change that; only a new scan where the check passes can.' }
  if (l.review_reason) return { ok: false, reason: 'dazl could not confirm this lead. Check the source under Needs your review first.' }
  if (l.window_held) return { ok: false, reason: 'Outside the time window you asked for, or its date is unknown. Research only.' }
  if (evidenceStateOf({ evidence_excerpt: l.evidence_excerpt, confidence: l.confidence ?? null, human_confirmed_at: l.human_confirmed_at ?? null }) === 'unverified') return { ok: false, reason: 'Open the source to check the quote first.' }
  if (l.fit === 0 && l.intent === null) return { ok: false, reason: 'Graded as not a fit for your profile.' }
  if (l.recipient_refused === 'unreadable') return { ok: false, reason: 'dazl could not check this address just now, so Approve stays off. Reload the page to try again.' }
  const email = publishedEmail(l)
  if (!email) return { ok: false, reason: 'No published email address to draft to yet.' }
  const review = domainReviewFor({ id: l.id ?? '', contact: l.contact }, l.enrichments ?? [])
  if (review.state === 'required') return { ok: false, reason: review.binding ? 'Confirm the company website first.' : 'The email needs a visible source before you can confirm the website.' }
  if (deliverabilityBlocked(email, l.enrichments ?? [])) return { ok: false, reason: 'This address cannot receive mail (invalid domain or a failed mailbox check).' }
  if (l.currentness_held) return { ok: false, reason: 'Event timing is unknown. Review the source first.' }
  return { ok: true }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
// '2026-10-01' -> '1 Oct 2026'. Anything that is not a full date is shown as stored (never guessed into one).
const dayMonth = (d: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d); return m && +m[2] >= 1 && +m[2] <= 12 ? `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}` : d }
// The card's date line: the claimed event date when there is one; else the day a proof check found and dropped as too old or in
// the future (timingNote, lib/discover/reason-dates.ts reasonStaleNote), said as that; else the page's published date, saying the
// event date is unknown; else "No dated source". A date is never invented for an undated lead.
export function cardDate(eventDate: string | null, publishedAt?: string | null, opts: { dayVerified?: boolean; windowMissed?: boolean; timingNote?: string | null } = {}): string {
  // Attribute a source-backed date to the page. Anything unproven stays labeled as claimed.
  if (eventDate) {
    if (opts.dayVerified && opts.windowMissed) return `event date ${dayMonth(eventDate)} (verified on the cited source; outside the requested window)`
    if (opts.dayVerified) return `Date seen on the source page: ${dayMonth(eventDate)}`
    return `claimed event date ${dayMonth(eventDate)}`
  }
  // #2250: the proof of such a lead often prints its day, so "No dated source" beside it would be false.
  const stale = reasonStaleDay(opts.timingNote)
  if (stale) return `event date ${dayMonth(stale.day)} (${stale.future ? 'in the future, so not trusted' : `older than the ${stale.limitDays ? `${stale.limitDays}-day ` : ''}limit, so not a reason to write now`})`
  if (publishedAt) return `published ${dayMonth(publishedAt)}, event date unknown`
  return 'No dated source'
}

// The count bar over the cards. Rejected = rejected cards; Approved = cards whose email was approved in Outreach
// (lib/outreach/scan-drafts.ts leadEmailStates; #2611: writing or opening a draft never approves); To review = the rest.
// When this scan's emails could not be read, Approved is unknown (null) rather than guessed.
export function cardCounts(leads: { id: string; quarantined_at?: number | null }[], approvedLeads: Set<string> | null): { approved: number | null; rejected: number; toReview: number | null } {
  const rejected = leads.filter(l => l.quarantined_at).length
  if (!approvedLeads) return { approved: null, rejected, toReview: null }
  const approved = leads.filter(l => !l.quarantined_at && approvedLeads.has(l.id)).length
  return { approved, rejected, toReview: leads.length - rejected - approved }
}

// Display only. The stored citation and the newest crawl can each belong to
// a colleague. Keep the full review binding when it names the selected buyer.
export function discoveryDisplayEvidence<T extends PublishedEmailLead>(lead: T, address?: string): T {
  const matches = (value?: string | null) => !!address && value?.trim().toLowerCase() === address
  const rows = lead.enrichments ?? []
  const latest = pickCrawledEmail(rows)
  const cited = matches(lead.contact)
  const restricted = rows.filter(r => r.connector === 'sitecrawl' && r.kind === 'email' && matches(r.value))
    .map(r => readContextLabel(r.label, r.source_url ?? '')).find(contextRestriction)
  return {
    ...lead, contact: cited ? lead.contact : null,
    contact_context: restricted ?? (cited ? lead.contact_context : null),
    // A confirmation for a different recipient cannot confirm a smaller set.
    enrichments: latest && !matches(latest.value) ? rows.filter(r =>
      !(r.connector === 'user' && r.kind === 'domain_review') &&
      !(r.connector === 'sitecrawl' && r.kind === 'email' && !matches(r.value))) : rows,
  }
}

export function leadCardSummary(l: CardLead & { name?: string; published_at?: string | null; fit_rationale?: string | null; timing_note?: string | null }, buyerRoles = ''): LeadCardSummary {
  const card = opportunityCard(l, buyerRoles)
  // A crawl may name a different employee. Only the discovery contact passed
  // the run's buyer checks, including the fallback to a proven company inbox.
  const found = discoverContact(l)
  const email = found ? found.email?.address : publishedEmail(l)
  // A company's own published inbox (info@ ...) is said as one, never passed off as the named person's address (#2704: "shared inbox"),
  // and an address the paid lookup found says that no page printed it.
  const lookup = found ? discoverProviderNote(l) : null
  const inbox = found?.companyInbox ? ` (${SHARED_INBOX_LABEL})` : lookup ? ` (${lookup})` : ''
  const contactNoPerson = email ? email + inbox : found ? null : (l.contact?.trim() || null)
  const contact = card.who ? `${card.who.name}${card.who.title ? `, ${card.who.title}` : ''}${email ? ` - ${email}${inbox}` : ''}` : contactNoPerson
  // #1037: why nobody is named, in the card's own words: every listed title ruled out, or no buyer the company's own site names
  const titlesRuledOut = card.missing.some(m => /every listed person has a past, negated or assistant-to title/.test(m))
  const displayed = found ? discoveryDisplayEvidence(l, found.email?.address) : l
  const contactStatus = contact ? statusOf(displayed, !!card.who, titlesRuledOut, found?.email?.address) : null
  const person = card.who ? { name: card.who.name, title: card.who.title, roleRelevant: buyerRoles.trim() && card.who.title ? titleMatches(card.who.title, buyerRoles).length > 0 : null } : null
  const r = contactRoute(l, person, undefined, found?.email ?? undefined)
  const route = r.channel === 'none' || (found && r.email && r.email !== email) ? null : r
  let sourceHost = l.source_url
  try { sourceHost = new URL(l.source_url).hostname.replace(/^www\./, '') } catch { /* keep the raw value */ }
  return {
    company: l.company || l.name || 'Unnamed company',
    contact,
    ...(!contactNoPerson && displayedCompanyPhones(l).length ? { mainLineOnly: true } : {}),
    contactNoPerson,
    contactStatus,
    route,
    // The research rationale when there is one, else the saved signal claim itself. One line, never invented.
    // #377: the fit rationale (timing kept apart) when the leads API separated one, else as before.
    why: firstSentence(l.fit_rationale?.trim() || l.why?.trim() || l.signal),
    timing: l.fit_rationale?.trim() && l.why?.trim() ? firstSentence(l.why) : null,
    sourceUrl: l.source_url,
    sourceHost,
    date: cardDate(l.event_date, l.published_at, { dayVerified: l.day_verified === true, windowMissed: l.window_missed === true, timingNote: l.timing_note }),
    approve: approveState(l),
    linkedin: discoverLinkedIn(l as never),
  }
}

function statusOf(l: CardLead & PublishedEmailLead, personShown: boolean, titlesRuledOut: boolean, selected?: string): { confirmed: boolean; text: string } {
  if (l.quarantined_at) return { confirmed: false, text: 'Quarantined or rejected: do not contact.' }
  const rows = l.enrichments ?? []
  const notes: string[] = []
  const pc = publishedContact({ contact: l.contact, source_url: l.source_url, evidence_excerpt: l.evidence_excerpt, enrichments: rows })
  const purpose = selected ? classifyPurpose(selected, l.contact_context) : null
  const restricted = purpose?.purpose === 'non-sales' || pc?.purpose === 'non-sales'
  if (restricted) notes.push(`Restricted inbox (${purpose?.hint ?? pc?.purposeHint ?? 'not for sales'}): not a sales contact.`)
  const id = contactIdentity(l)
  const established = id.state === 'cited' || id.state === 'fact' || id.state === 'user_confirmed'
  if (!established) notes.unshift(id.state === 'identified' ? `${id.text}.` : `Unconfirmed - ${id.state === 'none' ? id.text : `name match only: ${id.text}`}.`)
  if (personShown) { /* PM #1540: the person is shown plainly - no hedge copy */ } else if (rows.some(r => r.kind === 'contact' || r.kind === 'person')) notes.push(titlesRuledOut ? 'Listed people have past, negated or assistant titles; no current buyer named.' : 'No buyer named on the company\'s own site.')
  const confirmed = established && !restricted
  return { confirmed, text: confirmed ? [`Confirmed: ${id.text}.`, ...notes].join(' ') : notes.join(' ') }
}
