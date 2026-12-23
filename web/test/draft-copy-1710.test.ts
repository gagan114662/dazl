// #1710: drafts read like a system log. The new composer (lib/outreach/draft-copy.ts) must produce a short
// personal note: the lead's own saved words referenced in prose, the seller's offer as a sentence, no raw
// URLs, no system wording. This file fails on main (the composer does not exist there) and pins the
// acceptance strings from the issue: no 'Saved excerpt', no 'contact address published', no 'About <name>:',
// no http(s) URL anywhere in the draft.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { composeDraftCopy, DraftCopyError } from '../lib/outreach/draft-copy.ts'

// The prod repro shape (Quest, MadeThis draft): address page differs from the source page, excerpt present,
// offer is the raw stored profile line.
const lead = (over: Record<string, unknown> = {}) => ({
  name: 'Alex Chen', company: 'MadeThis', confidence: 90, signal: 'MadeThis is hiring SDRs',
  evidence_excerpt: 'MadeThis is hiring two SDRs to sell its AI design tool',
  source_url: 'https://madethis.example/about', ...over,
})
const OFFER = 'a B2B sales-automation SaaS to small marketing agencies'
const BANNED = /Saved excerpt|contact address published|About \S+:|https?:\/\//

test('the composed draft contains none of the system-log strings and no URL', () => {
  const d = composeDraftCopy(lead(), 'Northstar Bookkeeping', OFFER)
  assert.doesNotMatch(d.subject + '\n' + d.body, BANNED)
})

test('it is a short personal note: first name, the signal in words, the offer as a sentence, one ask', () => {
  const d = composeDraftCopy(lead(), 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /^Hi Alex,/)
  assert.match(d.body, /I saw MadeThis is hiring two SDRs/, 'the saved signal is referenced in plain words')
  assert.doesNotMatch(d.body, /"/, 'the source sentence is not quoted word for word in quotation marks')
  assert.match(d.body, /we offer a B2B sales-automation SaaS/, 'the profile line becomes a sentence, not a paste')
  assert.match(d.body, /Open to a quick chat\?/, 'one short ask')
  assert.ok(d.body.trimEnd().endsWith('Thanks,\nNorthstar Bookkeeping'), 'signs with the customer business name')
  assert.match(d.subject, /MadeThis/)
  const words = d.body.split(/\s+/).filter(Boolean).length
  assert.ok(words <= 120, `body is ${words} words, over the 120 cap`)
})

test('no excerpt and no signal: still a complete note, and nothing is invented to fill the gap', () => {
  const d = composeDraftCopy(lead({ evidence_excerpt: null, signal: null }), 'Northstar Bookkeeping', OFFER)
  assert.doesNotMatch(d.body, BANNED)
  assert.doesNotMatch(d.body, /hiring|SDR/, 'no signal is fabricated')
  assert.match(d.body, /^Hi Alex,/)
  assert.match(d.body, /we offer a B2B sales-automation SaaS/)
})

test('a verb-led offer reads as a sentence too, and a long offer is trimmed at a word boundary', () => {
  const d = composeDraftCopy(lead(), 'Northstar Bookkeeping', 'Find leads from public signals, with source links and quotes, for small sales teams everywhere in the world today')
  assert.match(d.body, /At Northstar Bookkeeping, we find leads from public signals/)
  const words = d.body.split(/\s+/).filter(Boolean).length
  assert.ok(words <= 120, `body is ${words} words, over the 120 cap`)
})

test('a bare noun-phrase offer is framed with we offer, never as a broken verb sentence', () => {
  const a = composeDraftCopy(lead(), 'Northstar Bookkeeping', 'Public-source lead finding software.')
  assert.match(a.body, /At Northstar Bookkeeping, we offer public-source lead finding software\./)
  const b = composeDraftCopy(lead(), 'Northstar Bookkeeping', 'Sales prospecting software for B2B sales teams')
  assert.match(b.body, /At Northstar Bookkeeping, we offer sales prospecting software for B2B sales teams\./)
  assert.doesNotMatch(b.body, /we sales prospecting/)
})

test('missing seller name or offer refuses with the same codes the template uses', () => {
  assert.throws(() => composeDraftCopy(lead(), '', OFFER), (e: unknown) => e instanceof DraftCopyError && e.code === 'seller_context_required')
  assert.throws(() => composeDraftCopy(lead(), 'Northstar Bookkeeping', ''), (e: unknown) => e instanceof DraftCopyError && e.code === 'seller_offer_required')
  assert.throws(() => composeDraftCopy(lead(), 'Northstar Bookkeeping', '   '), (e: unknown) => e instanceof DraftCopyError && e.code === 'seller_offer_required')
})

test('(Qodo) a third-person offer opener is converted to its base verb after "we"', () => {
  const d = composeDraftCopy(lead(), 'Northstar Bookkeeping', 'Helps sales teams close deals')
  assert.match(d.body, /At Northstar Bookkeeping, we help sales teams close deals\./)
  assert.doesNotMatch(d.body, /we helps/)
})

test('(Qodo) URLs embedded in the excerpt or the offer never reach the draft', () => {
  const d = composeDraftCopy(lead({ evidence_excerpt: 'MadeThis is hiring: https://madethis.example/jobs two SDRs' }), 'Northstar Bookkeeping', 'Find leads at https://northstar.example/pricing for sales teams')
  assert.doesNotMatch(d.subject + '\n' + d.body, /https?:\/\/|www\./)
  assert.match(d.body, /I saw MadeThis is hiring/)
})

test('(Qodo) the 120-word cap holds even when every field is many short words', () => {
  const many = (n: number) => Array.from({ length: n }, () => 'a').join(' ')
  const d = composeDraftCopy(lead({ evidence_excerpt: `MadeThis ${many(300)}` }), 'Northstar Bookkeeping', many(300))
  const words = d.body.split(/\s+/).filter(Boolean).length
  assert.ok(words <= 120, `body is ${words} words`)
})

test('unverified and human-only excerpts never produce an I saw opener', () => {
  for (const unverified of [
    { ...lead(), confidence: null, human_confirmed_at: null },
    { ...lead(), confidence: null, human_confirmed_at: 1 },
    { ...lead(), evidence_excerpt: null },
  ]) {
    const draft = composeDraftCopy(unverified, 'Northstar Bookkeeping', OFFER)
    assert.doesNotMatch(draft.body, /\bI saw\b|hiring|SDRs/i)
  }
})

test('a capitalized article is lowered in the offer while B2B and SaaS keep their casing', () => {
  for (const offer of [OFFER, 'A' + OFFER.slice(1)]) {
    assert.match(composeDraftCopy(lead(), 'Northstar Bookkeeping', offer).body, /At Northstar Bookkeeping, we offer a B2B sales-automation SaaS to small marketing agencies\./)
  }
  assert.match(composeDraftCopy(lead(), 'Northstar Bookkeeping', 'B2B sales-automation SaaS').body, /At Northstar Bookkeeping, we offer B2B sales-automation SaaS\./)
})

test('a held signal with a stored excerpt still gets a neutral opener', () => {
  const held = { ...lead(), review_reason: 'quote_unconfirmed' }
  assert.doesNotMatch(composeDraftCopy(held, 'Northstar Bookkeeping', OFFER).body, /\bI saw\b|hiring|SDRs/i)
})

test('a verified signal day is included in the opener, with one short ask', () => {
  const dated = { ...lead(), event_date: '2025-11-12', event_date_proof: 'page_bound' }
  const { body } = composeDraftCopy(dated, 'Northstar Bookkeeping', OFFER)
  assert.match(body, /November 12, 2025.*MadeThis is hiring two SDRs/i)
  assert.match(body, /Open to a quick chat\?/)
  assert.equal((body.match(/\?/g) ?? []).length, 1)
})

test('unverified, future and held signal days stay out of the draft', () => {
  for (const fields of [
    { event_date: '2025-11-12', event_date_proof: null },
    { event_date: '2999-11-12', event_date_proof: 'page_bound' },
    { event_date: '2025-11-12', event_date_proof: 'page_bound', review_reason: 'needs_review' },
  ]) {
    assert.doesNotMatch(composeDraftCopy({ ...lead(), ...fields }, 'Northstar Bookkeeping', OFFER).body, /November 12/)
  }
})

test('control: an excerpt with no machine check and no human confirmation still stays out of the draft', () => {
  const d = composeDraftCopy(lead({ confidence: null }), 'Northstar Bookkeeping', OFFER)
  assert.doesNotMatch(d.body, /hiring|SDR/)
  assert.match(d.body, /I came across MadeThis and thought it was worth writing directly\./)
})

test('a long excerpt is cut at a sentence end, never mid-clause', () => {
  const long = 'Peerbound announced today that it has opened its Founding Account Executive search with a strong preference for founders who have sold developer tools before. The posting says the company plans to double the go-to-market team by spring, and the hire will own the entire outbound motion end to end.'
  const d = composeDraftCopy(lead({ company: 'Peerbound, Inc.', evidence_excerpt: long }), 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /sold developer tools before\./)
  assert.doesNotMatch(d.body, /who have sold\.\n/)
})

test("the company's own name keeps its casing inside the quoted excerpt", () => {
  const d = composeDraftCopy(lead({ company: 'Peerbound, Inc.', evidence_excerpt: 'Peerbound announced today that it is hiring a founding account executive.' }), 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /I saw that Peerbound announced today/)
  assert.doesNotMatch(d.body, /peerbound announced/)
})

test('an all-caps source line is sentence-cased, not pasted shouting', () => {
  const d = composeDraftCopy(lead({ company: 'Peerbound, Inc.', evidence_excerpt: 'PEERBOUND IS HIRING A FOUNDING AE FOR ITS ENTERPRISE SALES TEAM' }), 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /I saw that Peerbound is hiring a founding AE for its enterprise sales team\./)
  assert.doesNotMatch(d.body, /[A-Z]{5,}/)
})

test('(Qodo) brand and country abbreviations keep their caps in an all-caps excerpt', () => {
  const d = composeDraftCopy(lead({ company: 'IBM Canada', evidence_excerpt: 'IBM IS HIRING IN THE US' }), 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /I saw that IBM is hiring in the US\./)
  assert.doesNotMatch(d.body, /Ibm/)
})

test('(Qodo) an all-caps seller offer keeps its abbreviations and reads calm', () => {
  const d = composeDraftCopy(lead(), 'Northstar Bookkeeping', 'CRM AUTOMATION FOR SALES TEAMS')
  assert.match(d.body, /we offer CRM automation for sales teams\./)
})

test('(Qodo) a title abbreviation is never treated as the sentence end of a factual opener', () => {
  const long = 'The dental group announced that its Oakville clinic will expand to six operatories while adding evening hours on weekdays, a change the practice says reflects demand, and the expanded team will be led by Dr. Smith, who joined from a large hospital dental department where she supervised resident dentists and taught restorative technique to new graduates for many years'
  const d = composeDraftCopy(lead({ company: 'Peerbound, Inc.', evidence_excerpt: long }), 'Northstar Bookkeeping', OFFER)
  assert.doesNotMatch(d.body, /by Dr\.\n/)
  assert.doesNotMatch(d.body, /led by Dr\.$/)
})

// Live regression, 2026-11-28 (job fd5fffad): the saved excerpt of a job posting is its title line, and the opener read
// "I saw that on November 23, 2026, staff Accountant/ Senior Staff Accountant." A title is not a statement: it is named as the posting.
test('#1710 a job posting whose saved line is its title is named as a posting, never run on as a sentence', () => {
  const d = composeDraftCopy({ name: 'Jessica Gray', company: 'Buchanan Barry LLP', confidence: 85, event_date: '2026-11-23', event_date_proof: 'page_bound',
    signal: 'Hiring a Staff Accountant / Senior Staff Accountant in Calgary (posted Nov 23, 2026)', evidence_excerpt: 'Staff Accountant/ Senior Staff Accountant' }, 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /I saw your job posting for Staff Accountant\/ Senior Staff Accountant, dated November 23, 2026\./)
  assert.doesNotMatch(d.body, /I saw that on/)
  assert.doesNotMatch(d.subject + '\n' + d.body, BANNED)
})
test('#1710 the same posting with no verified day names the posting without a date', () => {
  const d = composeDraftCopy({ name: 'Jessica Gray', company: 'Buchanan Barry LLP', confidence: 85, signal: 'Hiring a Staff Accountant in Calgary', evidence_excerpt: 'Staff Accountant - Buchanan Barry LLP' }, 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /I saw your job posting for Staff Accountant\./)
})
test('#1710 control: a hiring line that is a statement about the company stays a sentence, and a non-hiring signal is untouched', () => {
  assert.match(composeDraftCopy(lead(), 'Northstar Bookkeeping', OFFER).body, /I saw MadeThis is hiring two SDRs/)
  const d = composeDraftCopy({ name: 'Sam Lee', company: 'Acme', confidence: 90, signal: 'Acme raised a Series A', evidence_excerpt: 'the company raised $12 million in a Series A round' }, 'Northstar Bookkeeping', OFFER)
  assert.match(d.body, /I saw that the company raised \$12 million/)
})

test('a headline is referenced as news without turning a planned event into a fact', () => {
  for (const evidence_excerpt of ['November 12, 2025, Cedar Studio to Move Its Office', 'Cedar Studio to Move Its Office', 'Cedar Studio to move its office', 'CEDAR STUDIO TO MOVE ITS OFFICE']) {
    const d = composeDraftCopy(lead({ company: 'Cedar Studio', signal: 'Office relocation', signal_kind: 'news', event_date: '2025-11-12', event_date_proof: 'page_bound', evidence_excerpt }), 'Northstar', OFFER)
    assert.match(d.body, /I saw the November 12, 2025 news about Cedar Studio\./)
    assert.doesNotMatch(d.body, /to move|has moved/i)
  }
})

test('a long unbroken excerpt is never cut into a claim, and a short first sentence survives', () => {
  const over = 'Cedar Studio plans ' + 'a possible expansion '.repeat(21) + 'only if the permit is granted.'
  const draft = (evidence_excerpt: string) => composeDraftCopy(lead({ company: 'Cedar Studio', signal: 'Office relocation', signal_kind: 'news', evidence_excerpt }), 'Northstar', OFFER).body
  assert.match(draft(over), /I saw the news about Cedar Studio\./)
  assert.doesNotMatch(draft(over), /possible expansion/)
  assert.match(draft('Cedar Studio opened a second office. ' + over), /Cedar Studio opened a second office\./)
  assert.doesNotMatch(draft('Cedar Studio opened a second office. ' + over), /possible expansion/)
})

test('the saved headline date is not itself date proof and held text stays out', () => {
  const news = { company: 'Cedar Studio', signal: 'Office relocation', evidence_excerpt: 'November 12, 2025, Cedar Studio to Move Its Office' }
  assert.doesNotMatch(composeDraftCopy(lead(news), 'Northstar', OFFER).body, /November|Move/)
  assert.doesNotMatch(composeDraftCopy(lead({ ...news, review_reason: 'needs_review' }), 'Northstar', OFFER).body, /news|Move|November/)
})

test('questions do not become claims and a long technical source is not called news', () => {
  const tail = ' possible changes'.repeat(44)
  for (const evidence_excerpt of ['Is Cedar Studio launching a service?', 'Is Cedar Studio launching a service?' + tail, 'The integration supports' + tail]) {
    const d = composeDraftCopy(lead({ company: 'Cedar Studio', signal: 'Software integration', signal_kind: 'tech', evidence_excerpt }), 'Northstar', OFFER)
    assert.doesNotMatch(d.body, /news|launching|integration/)
    assert.match(d.body, /I came across Cedar Studio/)
  }
})

// Review of the live composer over a dazl.ai account's newest 2,287 leads on 8afb451ad (2026-12-23): 15 of 878 named
// contacts were greeted "Hi Dr.," and three "Hi K.," (people replaced).
test('#1710 a title or an initial is never greeted as the first name', () => {
  const hi = (name: string) => composeDraftCopy(lead({ name }), 'Northstar Bookkeeping', OFFER).body.split('\n')[0]
  assert.equal(hi('Dr. Nadia Ross'), 'Hi Nadia,')
  assert.equal(hi('Dr Nadia Ross'), 'Hi Nadia,')
  assert.equal(hi('Dr. Ross'), 'Hi Dr. Ross,')
  assert.equal(hi('K. Ross'), 'Hi there,')
  assert.equal(hi('Dr. K. Ross'), 'Hi there,')
  assert.equal(hi('Dr.'), 'Hi there,')
  assert.equal(hi('Professor Nadia Ross'), 'Hi Nadia,')
  assert.equal(hi('Prof Dr Nadia Ross'), 'Hi Nadia,')
  assert.equal(hi('Mr and Mrs Ross'), 'Hi there,')
  assert.equal(hi('dr ross'), 'Hi there,')
  assert.equal(hi('Dr. Ross Jr.'), 'Hi Dr. Ross,')
  // control
  assert.equal(hi('Nadia Ross'), 'Hi Nadia,')
  assert.equal(hi("Mary-Jane O'Neil"), 'Hi Mary-Jane,')
})
