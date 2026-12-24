import { test } from 'node:test'
import assert from 'node:assert/strict'
import { approveState, cardCounts, cardDate, leadCardSummary } from '../lib/scan/lead-card.ts'
import type { CardLead } from '../lib/scan/opportunity.ts'

const base: CardLead = {
  id: 'a'.repeat(24), company: 'Bright Dental', signal: 'Bright Dental opened a second office in Dublin, OH', source_url: 'https://www.news.example/bright',
  evidence_excerpt: 'Bright Dental opened a second office', event_date: '2026-10-01', date_status: 'unverified', review_reason: null,
  fit: 4, intent: 3, why: 'Two-location practice that matches your dental owner profile. It also hired staff.', icp_match: null,
  company_domain: 'brightdental.example', contact: 'hello@brightdental.example', confidence: 80, human_confirmed_at: null,
  enrichments: [],
}

test('the card shows company, contact, one line of why, source host and the claimed date', () => {
  const s = leadCardSummary(base)
  assert.equal(s.company, 'Bright Dental')
  assert.equal(s.contact, 'hello@brightdental.example')
  assert.equal(s.why, 'Two-location practice that matches your dental owner profile.')
  assert.equal(s.sourceHost, 'news.example')
  assert.equal(s.date, 'claimed event date 1 Oct 2026')
  assert.deepEqual(s.approve, { ok: true })
})

test('without a rationale the why line is the saved signal claim; unknowns stay unknown', () => {
  const s = leadCardSummary({ ...base, why: null, contact: null, event_date: null })
  assert.equal(s.why, base.signal)
  assert.equal(s.contact, null)
  assert.equal(s.date, 'No dated source')
})

// #2610: in the owner's staging searches (dental clinics; hiring Series A SaaS companies) "Why this matched" ended at the
// period of "Dr." and at the 220-character cap mid-word. The wording below is that search's research, names replaced.
const whyLine = (why: string) => leadCardSummary({ ...base, why }).why

test('#2610 the why line does not end at a title, company, street or month abbreviation', () => {
  const coOwner = 'As co-owner of a dental clinic in Oakville, Dr. Okafor would be the decision-maker for purchasing outbound B2B SaaS sales services targeting dental clinics.'
  assert.equal(whyLine(coOwner), coOwner)
  const ownerDentist = 'Harbourview Dental is an owner-operated dental clinic in Oakville, ON; Dr. Sam Okafor is co-owner and dentist, making him the decision-maker for any outbound sales or B2B SaaS services the practice might procure.'
  assert.equal(whyLine(ownerDentist), ownerDentist)
  assert.equal(whyLine('The careers page names the office manager, Mr. Okafor, as the hiring contact. The post is two weeks old.'),
    'The careers page names the office manager, Mr. Okafor, as the hiring contact.')
  assert.equal(whyLine('Lakeshore Dental opened a second clinic in St. Catharines in October. It is hiring a receptionist.'),
    'Lakeshore Dental opened a second clinic in St. Catharines in October.')
  assert.equal(whyLine('The hiring post comes from Lakeshore Dental Group Inc. (three clinics), which is adding a hygienist. It was posted this week.'),
    'The hiring post comes from Lakeshore Dental Group Inc. (three clinics), which is adding a hygienist.')
  assert.equal(whyLine('Lakeshore Dental posted the receptionist opening on Dec. 10 and is interviewing this month. The post names the office manager.'),
    'Lakeshore Dental posted the receptionist opening on Dec. 10 and is interviewing this month.')
  assert.equal(whyLine('The clinic has one owner-dentist—Dr. Okafor—who signs every hiring post. The post is two weeks old.'),
    'The clinic has one owner-dentist—Dr. Okafor—who signs every hiring post.')
  assert.equal(whyLine('The careers page is signed "Dr. Okafor, practice owner" and lists two openings. It was updated this week.'),
    'The careers page is signed "Dr. Okafor, practice owner" and lists two openings.')
})

test('#2610 an initial or a dotted degree does not end the why line, and a long line ends on a whole word', () => {
  assert.equal(whyLine('Harbourview Dentistry is a Halifax dental clinic with two locations and an owner-dentist (Dr. J. Sam Okafor, D.D.S.) who would be the decision-maker for bringing in temporary or permanent dental hygienists and assistants through a staffing agency.'),
    'Harbourview Dentistry is a Halifax dental clinic with two locations and an owner-dentist (Dr. J. Sam Okafor, D.D.S.) who would be the decision-maker for bringing in temporary or permanent dental hygienists and assistants…')
  assert.equal(whyLine('Northwind Labs closed a Series B in November 2026 with a new CEO incoming; a freshly funded B2B SaaS company under new leadership will need to accelerate revenue growth, making this an ideal moment to propose an outbound sales agency to build pipeline quickly. Its SVP Revenue is the direct buyer of outbound sales services.'),
    'Northwind Labs closed a Series B in November 2026 with a new CEO incoming; a freshly funded B2B SaaS company under new leadership will need to accelerate revenue growth, making this an ideal moment to propose an outbound…')
})

test('the date line never invents a date: claimed event date, else the published date, else "No dated source"', () => {
  assert.equal(cardDate('2026-10-12'), 'claimed event date 12 Oct 2026')
  assert.equal(cardDate(null, '2026-10-03'), 'published 3 Oct 2026, event date unknown')
  assert.equal(cardDate(null, null), 'No dated source')
  assert.equal(cardDate('2026-10'), 'claimed event date 2026-10', 'a partial date is shown as stored')
  assert.equal(leadCardSummary({ ...base, event_date: null, published_at: '2026-09-30' } as CardLead).date, 'published 30 Sep 2026, event date unknown')
})

test('#1716 the ready card shows the date seen on the source page without calling it verified', () => {
  const summary = leadCardSummary({ ...base, event_date: '2026-10-25', day_verified: true })
  assert.equal(summary.date, 'Date seen on the source page: 25 Oct 2026')
  assert.doesNotMatch(summary.date, /verified/i)
  assert.equal(cardDate('2026-11-04', null, { dayVerified: true }), 'Date seen on the source page: 4 Nov 2026')
})

// #2611: in the owner's staging searches, pressing Write a message moved the lead to Approved. Writing or opening a draft
// never approves; only approving its email in Outreach does.
test('#2611 count bar: rejected cards, cards whose email you approved in Outreach, and the rest to decide', () => {
  const L = [{ id: 'a' }, { id: 'b' }, { id: 'c', quarantined_at: 1 }, { id: 'd' }]
  assert.deepEqual(cardCounts(L, new Set(['a'])), { approved: 1, rejected: 1, toReview: 2 })
  assert.deepEqual(cardCounts(L, new Set()), { approved: 0, rejected: 1, toReview: 3 })
  assert.deepEqual(cardCounts(L, new Set(['c'])), { approved: 0, rejected: 1, toReview: 3 }, 'a rejected card is counted once, as rejected')
  assert.deepEqual(cardCounts(L, null), { approved: null, rejected: 1, toReview: null }, 'emails not loaded: Approved is unknown, not guessed')
})

test('Approve is offered only when every existing draft condition holds', () => {
  const blocked = (l: Partial<CardLead>) => { const a = approveState({ ...base, ...l }); return a.ok ? null : a.reason }
  assert.match(blocked({ quarantined_at: 1 })!, /Rejected/)
  assert.match(blocked({ review_reason: 'quote_unconfirmed' })!, /could not confirm/)
  assert.match(blocked({ window_held: true })!, /time window/)
  assert.match(blocked({ confidence: null, human_confirmed_at: null })!, /Open the source to check the quote first/)
  assert.match(blocked({ fit: 0, intent: null })!, /not a fit/)
  assert.match(blocked({ contact: null })!, /No published email/)
  assert.match(blocked({ contact: 'privacy@brightdental.example' })!, /No published email/)
  assert.match(blocked({ currentness_held: true })!, /timing is unknown/)
  assert.equal(blocked({ confidence: null, human_confirmed_at: 1700000000 }), null, 'a lead you confirmed can be approved')
})

// Instinct #231: the compact card must never present an unconfirmed contact as the company's established contact.
type Row = NonNullable<CardLead['enrichments']>[number]
const dom = (site: string, token: string, url = 'https://news.example/bright'): Row => ({ connector: 'sitecrawl', kind: 'domain', value: `${site}|${token}`, label: `domain-basis-v1:${token}`, source_url: url })
const dana: Row = { connector: 'sitecrawl', kind: 'person', value: 'Dana Smith, Practice owner', label: 'x', source_url: 'https://name-guessed.example/team' }
const crawled = (e: string): Row => ({ connector: 'sitecrawl', kind: 'email', value: e, label: null, source_url: 'https://name-guessed.example/contact' })
const status = (over: Partial<CardLead>) => leadCardSummary({ ...base, ...over }, 'Practice owner').contactStatus

test("Instinct's repro: name-guessed website, crawled address and a listed person read as unconfirmed beside the contact", () => {
  const s = leadCardSummary({ ...base, contact: 'hello@name-guessed.example', company_domain: null, enrichments: [dom('name-guessed.example', 'name_probe', 'https://name-guessed.example/'), crawled('hello@name-guessed.example'), dana] }, 'Practice owner')
  // #1037 (Quest): a person on a site only GUESSED by name is never presented as the buyer: the card shows the address and names nobody
  assert.doesNotMatch(s.contact!, /Dana Smith/)
  assert.equal(s.contact, 'hello@name-guessed.example')
  assert.equal(s.contactStatus!.confirmed, false)
  assert.match(s.contactStatus!.text, /^Unconfirmed - name match only: name-guessed\.example: found by name search, not linked from the source\./)
  assert.doesNotMatch(s.contactStatus!.text, /Role as listed/)
  // and it never blames her title: she is not a buyer because nothing on the company's confirmed site names her
  assert.doesNotMatch(s.contactStatus!.text, /past, negated or assistant/)
  assert.match(s.contactStatus!.text, /No buyer named on the company's own site\./)
  assert.equal(s.approve.ok, false, 'drafting stays blocked')
})

test('conflicting websites: unconfirmed, names the competing sites', () => {
  const st = status({ contact: 'hello@a-dental.example', enrichments: [dom('a-dental.example', 'name_probe'), dom('b-dental.example', 'evidence_link_domain_label'), crawled('hello@a-dental.example')] })!
  assert.equal(st.confirmed, false)
  assert.match(st.text, /several websites recorded \(a-dental\.example, b-dental\.example\); which one is theirs is not settled/)
})

test('people with past or assistant titles are not shown as the buyer', () => {
  const former: Row = { ...dana, value: 'Pat Lee, Former practice owner' }
  const s = leadCardSummary({ ...base, enrichments: [dom('brightdental.example', 'evidence_own_domain', base.source_url), former] }, 'Practice owner')
  assert.doesNotMatch(s.contact!, /Pat Lee/)
  assert.match(s.contactStatus!.text, /Listed people have past, negated or assistant titles; no current buyer named\./)
})

test('a restricted-purpose inbox is labelled, never treated as a sales contact', () => {
  const st = status({ contact: 'privacy@brightdental.example' })!
  assert.equal(st.confirmed, false)
  assert.match(st.text, /Restricted inbox \(privacy\): not a sales contact\./)
})

test('quarantined: never reads as an established contact', () => {
  assert.deepEqual(status({ quarantined_at: 1 }), { confirmed: false, text: 'Quarantined or rejected: do not contact.' })
})

test('address printed on the cited page reads as confirmed, with its basis', () => {
  assert.deepEqual(status({}), { confirmed: true, text: 'Confirmed: address printed on the cited page.' })
  assert.equal(status({ contact: null }), null)
})

test('a legacy lead with a confidence but no stored excerpt is not approvable (same evidence state as the gate)', () => {
  const a = approveState({ ...base, evidence_excerpt: null })
  assert.equal(a.ok, false)
  assert.match(a.ok ? '' : a.reason, /Open the source to check the quote first/)
})

test('#1037: contactNoPerson never carries a person the card synthesized (Leads shows it when leadPerson rejects that person)', () => {
  const l = { ...base, contact: null, enrichments: [{ kind: 'contact', value: 'Sam Roe', label: 'x', source_url: 'https://www.news.example/bright', confidence: null, connector: 'x' }] } as unknown as CardLead
  const s = leadCardSummary(l)
  assert.doesNotMatch(s.contactNoPerson ?? '', /Sam Roe/)
  assert.equal(leadCardSummary(base).contactNoPerson, 'hello@brightdental.example')
})

test('#1037 a provider person with a good title is not the buyer, and the status line says so without blaming the title', () => {
  const jane: Row = { connector: 'enrich:apollo', kind: 'contact', value: 'Jane Doe - CEO', label: 'Apollo, record dated 2026-10-20', source_url: 'https://www.linkedin.com/in/jane-doe-example' }
  const s = leadCardSummary({ ...base, contact: 'jane@brightdental.example', enrichments: [dom('brightdental.example', 'evidence_own_domain', base.source_url), jane] }, 'CEO')
  assert.doesNotMatch(s.contact!, /Jane Doe/)
  assert.doesNotMatch(s.contactStatus!.text, /past, negated or assistant/)
  assert.match(s.contactStatus!.text, /No buyer named on the company's own site\./)
})
