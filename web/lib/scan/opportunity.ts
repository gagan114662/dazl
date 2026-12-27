// Opportunity card (owner direction, issue #204): every lead reads as one decision, not a list of fields.
//   why this business - which profile criteria the grading matched
//   why now           - the dated event, its date status and the actual source
//   who               - the person to approach first, with how the company site was identified
//   angle             - the grading's own "why"
//   facts / assumptions / missing - certainty split, so an opening is never presented as proof of buyer intent
//   next              - one recommended next action, never ahead of the outreach gates
// Pure: built only from what the lead already stores. Nothing here is fetched, guessed or invented; anything unknown
// is listed under missing. Identity reuses the outreach provenance rules (weakest recorded basis governs, the user's
// own website review, several websites = conflict), so the card never claims more than the send gate accepts.
import { companyTied } from '../people/company-tie.ts'
import { onlyNameOnly, recommendedPerson, HISTORICAL_CONNECTORS, type PersonContact } from '../people/rank.ts'
import { leadPerson } from '../people/lead-person.ts'
import { discoverState, discoverApprove, discoverContact, discoverLinkedIn, discoverMissing, discoverProofHold, discoverSite, isDiscoverLead } from '../discover/card.ts'
import { domainBasisFor, publishedContact, PUBLISHED_EMAIL_RE, type DomainBasisKind } from '../outreach/published-email.ts'
import { eventDateCopy } from './date-copy.ts'
import { reasonStaleDay } from '../discover/reason-dates.ts'
import { domainReviewFor, type ReviewState } from '../outreach/domain-review-view.ts'

export interface CardLead {
  id?: string
  company: string; signal: string; source_url: string; evidence_excerpt: string | null
  event_date: string | null; date_status: string | null; review_reason: string | null
  fit: number | null; intent: number | null; why: string | null; icp_match: string | null
  company_domain: string | null; contact: string | null; quarantined_at?: number | null
  confidence?: number | null; human_confirmed_at?: number | null
  // The canonical timing state (lib/scan/scoreboard.ts via the leads route): the card's date lines and next
  // action must agree with the badge, never assert "claimed/unconfirmed" beside proof-backed timing (#498).
  timing?: 'proof_backed' | 'unconfirmed' | null
  // Event-day proof alone (lib/scan/scoreboard.ts eventDayVerified): true when the cited source dates the event, even
  // if the requested recency window is unresolved. Never derived from timing_reason (unresolved_recency precedes
  // no_proof in the predicate order, so the reason alone cannot imply proof).
  day_verified?: boolean
  // True when the requested recency window is known and the verified event day falls outside it (the canonical
  // reason 'out_of_window'). Distinct from an unresolved window - copy must not call a known miss "unresolved".
  window_missed?: boolean
  currentness_held?: boolean; window_held?: boolean
  recipient_refused?: string | null
  // A REQUIRED check that has not passed holds it (lib/scan/held-state.ts requiredGateHeld, #1062): no confirmation releases it.
  gate_held?: boolean
  enrichments?: { connector: string; kind: string; value: string; label: string | null; source_url: string; retrieved_at?: number | null }[]
}
export interface OpportunityCard {
  whyThisBusiness: string
  whyNow: { claim: string; date: string | null; dateNote: string; source: string; quote: string | null }
  who: { name: string; title: string | null; link: string | null; identity: string } | null
  angle: string | null
  facts: string[]
  assumptions: string[]
  missing: string[]
  next: string
}

const CRITERIA: [keyof Match, string][] = [['role', 'buyer role'], ['industry', 'industry'], ['size', 'company size'], ['location', 'location']]
type Match = { role: string; industry: string; size: string; location: string; note?: string }
const parseMatch = (s: string | null): Match | null => { try { const m = s ? JSON.parse(s) : null; return m && typeof m === 'object' ? m as Match : null } catch { return null } }
const PHONE = /\+?\d[\d\s().-]{6,}\d/

const BASIS_TEXT: Record<DomainBasisKind, string> = {
  own_domain: 'the cited page is on this site',
  linked: 'linked from the cited page and the name matches; not proof the site is theirs',
  link_text_only: 'linked from the cited page by link text only',
  name_probe: 'found by name search, not linked from the source',
  unrecorded: 'how this site was chosen was not recorded',
  cited_page: 'the cited page',
}
export type Identity = { text: string; state: 'fact' | 'user_confirmed' | 'unconfirmed' | 'conflict'; site: string | null; identityChecked?: boolean }
// The lead facts identity needs: which websites the crawl recorded, how each was chosen, and any user review. Shared
// with the contact route (outreach/contact-route.ts), which must agree with the card's identity line.
export function identityOf(l: { id?: string; contact: string | null }, rows: { connector: string; kind: string; value: string; label?: string | null; source_url?: string | null }[], review?: () => ReviewState): Identity | null {
  const sites = [...new Set(rows.filter(r => r.connector === 'sitecrawl' && r.kind === 'domain').map(r => r.value.toLowerCase().split('|')[0]).filter(Boolean))]
  if (sites.length === 0) return null
  if (sites.length > 1) return { text: `several websites recorded (${sites.join(', ')}); which one is theirs is not settled`, state: 'conflict', site: null }
  const site = sites[0]
  const b = domainBasisFor(`x@${site}`, rows)
  if (b.kind === 'own_domain') return { text: `${site}: ${BASIS_TEXT.own_domain}`, state: 'fact', site }
  const reviewed = l.id ? (review?.() ?? domainReviewFor({ id: l.id, contact: l.contact }, rows).state) === 'confirmed' : false
  if (reviewed) return { text: `${site}: you confirmed this is their site (${BASIS_TEXT[b.kind]})`, state: 'user_confirmed', site }
  const identityChecked = rows.some(r => r.connector === 'sitecrawl' && r.kind === 'domain_check' && r.value.toLowerCase() === `${site}|identity_checked`)
  return { text: `${site}: ${BASIS_TEXT[b.kind]}`, state: 'unconfirmed', site, ...(identityChecked ? { identityChecked } : {}) }
}

// How far the card's contact is established, for the compact lead card: the same identity facts the opportunity card
// uses (identityOf, the cited-email rule, domainReviewFor), reduced to a state and one plain line. Nothing is upgraded:
// anything short of the cited page, the site's own page, or the user's own website check reads as unconfirmed.
export type ContactIdentity = { state: 'cited' | 'fact' | 'user_confirmed' | 'identified' | 'unconfirmed' | 'conflict' | 'none'; text: string }
export function contactIdentity(l: CardLead): ContactIdentity {
  const rows = l.enrichments ?? []
  const ident = identityOf(l, rows)
  const pc = publishedContact({ contact: l.contact, source_url: l.source_url, evidence_excerpt: l.evidence_excerpt, enrichments: rows })
  const review = domainReviewFor({ id: l.id ?? '', contact: l.contact }, rows)
  if (PUBLISHED_EMAIL_RE.test((l.contact ?? '').trim().toLowerCase()) && pc?.source === 'lead' && review.state !== 'required') return { state: 'cited', text: 'address printed on the cited page' }
  if (ident?.state === 'conflict') return { state: 'conflict', text: ident.text }
  // #1571: a lead from the Claude discovery lane has no site-crawl record. Its website is the one the run stored on the lead, the same
  // value Details and the Website link show, so the card must not say none was identified. Identified is all it is: found by the search,
  // not confirmed as the company's own, and never one of the established states. No stored host name: not identified, as before.
  const found = !ident && isDiscoverLead(l as { source_kind?: string | null }) ? discoverSite(l.company_domain) : null
  if (found) return { state: 'identified', text: `Website identified: ${found}. Not confirmed as the company's own site` }
  if (!ident) return { state: 'none', text: "the company's own website was not identified" }
  if (ident.state === 'user_confirmed') return { state: 'user_confirmed', text: ident.text }
  if (ident.state === 'fact' && review.state !== 'required') return { state: 'fact', text: ident.text }
  return { state: 'unconfirmed', text: review.state === 'required' && ident.state === 'fact' ? `${ident.site}: you have not confirmed this website` : ident.text }
}

export function opportunityCard(l: CardLead, buyerRoles = '', now: Date = new Date()): OpportunityCard {
  // A lead from the Claude discovery lane says what its own run found: the person the run named for this seller, the proof page, and
  // plainly what is missing. None of the older engine's own-site and timing checks decide what is shown (launch brief, Step 3).
  if (isDiscoverLead(l as { source_kind?: string | null })) {
    const d = l as CardLead & { source_kind?: string | null; name?: string | null; date_status?: string | null; timing_note?: string | null; event_date_proof?: string | null; confidence: number | null }
    const c = discoverContact(d as never), approve = discoverApprove(d as never, now), missing = discoverMissing({ ...d, name: d.name ?? '', confidence: d.confidence ?? null } as never)
    const who = c?.person ? { name: c.person.name, title: c.person.title, link: c.person.linkedin, identity: c.person.source ? 'named on a public page' : 'named in the run' } : null
    if (!c?.email) missing.push('a published email address')
    const hold = discoverProofHold(d as never, now), reach = discoverLinkedIn(d as never)
    const next = l.quarantined_at ? 'None: quarantined.' : l.review_reason ? (hold && discoverState(d as never) === 'research' ? hold : 'Check the source yourself before using this lead.')
      : approve.ok ? `Draft a first message${who ? ` to ${who.name}` : ''} introducing your offer; mention the event only as context.`
      // #1579: the same rule as the "Message on LinkedIn" button (discoverLinkedIn). A proof hold (no date, a required check, not a fit)
      // is the next step in its own words; "Message ... on LinkedIn" is said only when that button is on the card.
      : hold ? hold : reach ? `Message ${reach.name} on LinkedIn yourself: open their profile and mention the event only as context.` : who ? `Find a way to reach ${who.name}.` : 'Find the person to contact before reaching out.'
    const stale = l.event_date ? null : reasonStaleDay(d.timing_note)
    const dateNote = stale ? `${stale.day}, ${stale.future ? 'in the future, so not trusted' : `older than the ${stale.limitDays ? `${stale.limitDays}-day ` : ''}limit`}`
      : !l.event_date ? 'event date unknown'
      : d.date_status !== 'verified' ? `${l.event_date}, event date unconfirmed`
      : d.event_date_proof === 'page_structured' ? `${l.event_date}, from the source page’s structured data`
      : d.event_date_proof === 'ats_structured' ? `${l.event_date}, from the job posting record`
      : `${l.event_date}, printed on the proof page`
    return {
      whyThisBusiness: l.why?.trim() || 'Found for your request.',
      whyNow: { claim: l.signal, date: l.event_date, dateNote, source: l.source_url, quote: l.evidence_excerpt },
      who, angle: l.why, facts: ['The proof page names this company.'], assumptions: ['The event is a reason to look closer, not proof they want to buy.'], missing, next,
    }
  }
  const rows = l.enrichments ?? []
  const match = parseMatch(l.icp_match)
  const matched = match ? CRITERIA.filter(([k]) => match[k] === 'match').map(([, n]) => n) : []
  const unknown = match ? CRITERIA.filter(([k]) => match[k] === 'unknown').map(([, n]) => n) : CRITERIA.map(([, n]) => n)
  const whyThisBusiness = l.fit == null ? 'Not graded against your profile yet.'
    : matched.length ? `Fits your profile (${l.fit}/5): matches ${matched.join(', ')}.` : `Graded ${l.fit}/5 against your profile; no single criterion confirmed.`

  const ageDays = l.event_date ? Math.floor((now.getTime() - Date.parse(`${l.event_date}T00:00:00Z`)) / 86_400_000) : null
  // date_status 'verified' is a legacy nearby-year verdict, not proof the page dates the EVENT; same wording as the lead
  // list and CSV (date-copy.ts). Never "confirmed on the page" (#198 live acceptance finding).
  const dateNote = !l.event_date ? 'event date unknown' : `${eventDateCopy(l.event_date, l.date_status, l.timing, { dayVerified: l.day_verified, windowMissed: l.window_missed })}, ${ageDays} days ago`

  const people: PersonContact[] = rows.filter(r => r.kind === 'contact' || r.kind === 'person').map(r => {
    const sep = r.kind === 'person' ? ', ' : ' - '; const i = r.value.indexOf(sep)
    return { name: (i < 0 ? r.value : r.value.slice(0, i)).trim(), title: i < 0 ? null : r.value.slice(i + sep.length).trim(), linkedin: r.source_url || null, connector: r.connector, ...(HISTORICAL_CONNECTORS.has(r.connector) ? { historical: true } : {}), ...(r.connector === 'search:people' && !companyTied(r.label) ? { nameOnly: true } : {}) }
  })
  const ident = identityOf(l, rows)
  // #1037: the card's "who" is only the buyer the company's own website names (lib/people/lead-person.ts: a person it lists, with a title and
  // the LinkedIn that page links), the same person the lead row names. A search result, provider record or filing is never recommended as
  // the buyer, held or ready: without an own-site buyer the card names nobody and says what is missing.
  const own = leadPerson(rows, buyerRoles, now.getTime(), ident)
  const top = own ? { name: own.name, title: own.title, linkedin: own.linkedin } : undefined
  // The SAME two rules createDraft enforces, not email syntax: publishedContact picks the address and classifies its
  // purpose from its own context label (support/privacy usage is rejected even when the local part is "hello");
  // domainReviewFor says whether the address's origin needs the user's website review. A contact that equals the address
  // the crawler recorded is NOT proof the cited page printed it, so "printed on the cited page" needs both: the contact
  // is an email and no review is required for it.
  const pc = publishedContact({ contact: l.contact, source_url: l.source_url, evidence_excerpt: l.evidence_excerpt, enrichments: rows })
  const review = domainReviewFor({ id: l.id ?? '', contact: l.contact }, rows)
  const citedEmail = PUBLISHED_EMAIL_RE.test((l.contact ?? '').trim().toLowerCase()) && pc?.source === 'lead' && review.state !== 'required'
  const who = top ? { name: top.name, title: top.title, link: top.linkedin, identity: citedEmail ? 'address printed on the cited page' : ident ? ident.text : 'company site not identified' } : null

  // Channels, only as far as the contact evidence supports them: what createDraft would accept (a press/support/careers
  // style inbox or context label cannot be drafted to); a phone number is a phone number, not an email draft.
  const draftable = !!pc && pc.purpose !== 'non-sales'
  const phone = PHONE.test(l.contact ?? '') || rows.some(r => r.kind === 'phone' && r.value)

  const machineQuote = !l.review_reason && !!l.evidence_excerpt && l.confidence != null
  const humanQuote = !machineQuote && !!l.evidence_excerpt && l.human_confirmed_at != null
  const facts: string[] = []; const assumptions: string[] = []; const missing: string[] = []
  if (machineQuote) facts.push('The quoted text was found on the cited page when the scan ran.')
  if (ident?.state === 'fact') facts.push(`Company site ${ident.text}.`)
  if (humanQuote) assumptions.push('You reviewed the quote yourself; dazl did not confirm it on the page.')
  if (l.fit != null) assumptions.push('Fit is the model\'s grade of the evidence, not something the company confirmed.')
  assumptions.push('The event is a reason to look closer, not proof they want to buy.')
  if (l.intent === 0) assumptions.push('No live buying trigger was confirmed.')
  if (ident && ident.state !== 'fact') assumptions.push(`Company site ${ident.text}.`)
  if (!l.event_date) missing.push('event date')
  else if (l.timing === 'proof_backed') facts.push(`The cited source dates the event to ${l.event_date}.`)
  else if (l.day_verified && l.window_missed) facts.push(`The cited source dates the event to ${l.event_date}, outside the requested recency window.`)
  else if (l.day_verified) facts.push(`The cited source dates the event to ${l.event_date}; whether it sits inside the requested recency window is unresolved.`)
  else assumptions.push(`The date ${l.event_date} is the event day as claimed; the page was not shown to date the event itself.`)
  const history = people.filter(p => p.historical)
  if (history.length) assumptions.push(`${history.map(p => `${p.name}${p.title ? ` (${p.title})` : ''}`).join('; ')} named in an SEC Form D filing: history as of the filing, not a current role and not a contact. Not recommended for outreach.`)
  // #1037: what clears the hold, as guidance; with nobody listed it is the same own-site buyer the gate needs
  const OWN_SITE_BUYER = 'a buyer named on the company\'s own site (a person it lists with a title and the LinkedIn its page links)'
  if (!top) missing.push(people.length ? (people.every(p => p.historical) ? 'a current buyer (the only named people are from an SEC filing: historical, not current)' : onlyNameOnly(people) ? 'a confirmed buyer (a search found people at a company with this name, but nothing confirms it is this company)' : recommendedPerson(people, buyerRoles) ? OWN_SITE_BUYER : 'a current buyer (every listed person has a past, negated or assistant-to title)') : OWN_SITE_BUYER)
  if (!ident && !citedEmail) missing.push('the company\'s own website')
  if (!draftable && !phone) missing.push('an email or phone')
  for (const u of unknown) missing.push(`${u} (not shown in the evidence)`)

  // Next action never runs ahead of the gates: quarantine, the user's time window, unconfirmed timing, source review,
  // identity, then the channel the evidence actually supports. A research event is context, not a confirmed need.
  const identityOpen = !citedEmail && (review.state === 'required' || !ident || ident.state === 'unconfirmed' || ident.state === 'conflict')
  const next = l.quarantined_at ? 'None: quarantined.'
    : l.window_held ? 'None: outside the time window you asked for, or undated. Research only.'
    // #1062: a required check that has not passed - checking the source cannot release it, so no step here asks for a check.
    : l.gate_held ? 'None: a required check (the sales-hiring proof) has not passed. Research only - checking the source cannot change that.'
    : l.review_reason ? 'Check the source yourself before using this lead.'
    : l.currentness_held ? (l.timing === 'proof_backed' || l.day_verified ? 'Review the source before any outreach.' : 'Review the source to confirm the timing before any outreach.')
    // #1037: the website comes first - only a confirmed site can name the buyer
    : identityOpen ? (ident?.state === 'conflict' ? 'Settle which website is theirs before reaching out.' : ident ? `Confirm ${ident.site} is their site before reaching out.` : 'Identify the company\'s own website before reaching out.')
    : !top ? 'Find the decision-maker before reaching out.'
    : draftable ? `Draft a first message to ${top.name} introducing your offer; mention the event only as context.`
    : phone ? `Call using the published number; there is no usable email to draft to.`
    : `Find a way to reach ${top.name}.`

  return { whyThisBusiness, whyNow: { claim: l.signal, date: l.event_date, dateNote, source: l.source_url, quote: l.evidence_excerpt }, who, angle: l.why, facts, assumptions, missing, next }
}
