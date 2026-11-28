// #1910, owner decision 2026-11-28: a job posting that the run saw in its own search results but that refuses to be read (Indeed,
// SimplyHired and Workopolis answer 401/403) is shown and can be sent to, with a label that says the posting was not read.
// Measured on dazl.ai (job fd5fffad): 5 of 8 leads were lost this way. Everything else about proof is unchanged, and no page is
// fetched from the network here.
import assert from 'node:assert/strict'
import test from 'node:test'
import { checkLead, isShown } from '../lib/discover/check.ts'
import type { DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'
import { discoverLine, discoverProofHold } from '../lib/discover/card.ts'
import { hasDiscoveryEventDate, LISTED_POSTING_NOTE } from '../lib/discover/timing.ts'
import { discoveredLead } from '../lib/scan/runner.ts'

const NOW = new Date('2026-11-28T12:00:00Z')
const URL_ = 'https://www.simplyhired.ca/job/TE0bz9xrOmaTooYI9ZPOqkE'
const lead = (over: Partial<DiscoveredLead> = {}): DiscoveredLead => ({
  company: 'Vertefeuille Rempel CPA LLP', domain: 'vertrempel.com', signal: 'Hiring a Senior Staff Accountant in Calgary (permanent, full-time, in-office)',
  signal_date: null, evidence_url: URL_, evidence_quote: 'Senior Staff Accountant - Vertefeuille Rempel CPA LLP',
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '', ...over,
})
const seen = (over: Partial<SeenPage> = {}): SeenPage[] => [{ url: URL_, title: 'Senior Staff Accountant - Vertefeuille Rempel CPA LLP - Calgary, AB', page_age: 'November 20, 2026', text: null, ...over }]
const refused = (async () => new Response('', { status: 403 })) as typeof fetch
const check = (l: DiscoveredLead, s: SeenPage[]) => checkLead(l, s, refused, 1000, NOW)

test('#1910 an unreadable posting whose search result carries the company and the quoted title is shown, dated by the index, and labelled', async () => {
  const c = await check(lead(), seen())
  assert.deepEqual([c.proof, c.proof_read_by, c.proof_basis, c.signal_seen, isShown(c)], ['listed', null, 'search_result', true, true])
  assert.deepEqual([c.date, c.date_source, c.date_on_page], ['2026-11-20', 'index', false], 'the day is the search index day, never called printed')
  const row = discoveredLead(c, 1)
  assert.equal(row.timing_note, LISTED_POSTING_NOTE)
  assert.deepEqual([row.event_date, row.event_date_proof, row.date_status], ['2026-11-20', null, 'unverified'], 'no page proof is claimed for the date')
  const card = { ...row, source_kind: 'discover', company_domain: 'vertrempel.com', review_reason: null, fit: 4, intent: 4 }
  assert.equal(hasDiscoveryEventDate(card), true)
  assert.equal(discoverProofHold(card as never, NOW), null, 'not held: it can be approved once a contact is found')
  assert.match(discoverLine(card as never), /Seen in search results; the posting itself was not read\./)
})

test('#1910 controls: nothing else about an unread page becomes proof', async () => {
  // the quoted line is not in the result's title
  let c = await check(lead(), seen({ title: 'Accounting jobs in Calgary, AB - Vertefeuille Rempel CPA LLP and 40 more' }))
  assert.deepEqual([c.proof, c.signal_seen, c.date], ['listed', false, null])
  // the title does not name the company
  c = await check(lead(), seen({ title: 'Senior Staff Accountant - Calgary, AB' }))
  assert.deepEqual([c.proof, c.signal_seen], ['unseen', false])
  // the quote is only the company's name: it states no role
  c = await check(lead({ evidence_quote: 'Vertefeuille Rempel CPA LLP' }), seen())
  assert.equal(c.signal_seen, false)
  // not a hiring signal: an unread news result is still not proof
  c = await check(lead({ signal: 'Opened a second office in Calgary', evidence_url: 'https://news.example/item', evidence_quote: 'Vertefeuille Rempel CPA LLP opens second office' }),
    [{ url: 'https://news.example/item', title: 'Vertefeuille Rempel CPA LLP opens second office', page_age: 'November 20, 2026', text: null }])
  assert.deepEqual([c.proof, c.signal_seen], ['listed', false])
  // the run never saw this address in its results
  c = await check(lead(), [])
  assert.deepEqual([c.proof, c.signal_seen], ['unseen', false])
  // the address is gone: a search result does not bring it back
  c = await checkLead(lead(), seen(), (async () => new Response('', { status: 404 })) as typeof fetch, 1000, NOW)
  assert.deepEqual([c.proof, isShown(c)], ['gone', false])
})

test('#1910 an unread posting the index dates more than 90 days ago, or not at all, is shown with no date and stays held', async () => {
  for (const page_age of ['July 1, 2026', null]) {
    const c = await check(lead(), seen({ page_age }))
    assert.deepEqual([isShown(c), c.date, c.date_source], [true, null, null])
    const row = discoveredLead(c, 1)
    assert.equal(row.timing_note, null)
    assert.match(discoverProofHold({ ...row, source_kind: 'discover', review_reason: null, fit: 4, intent: 3 } as never, NOW) ?? '', /no date/)
  }
})

test('#1910 control: an index date on any other lead still cannot authorize email', async () => {
  const row = { event_date: '2026-11-20', timing_note: 'The page prints no date. This is the day the search index dates the page.' }
  assert.equal(hasDiscoveryEventDate(row), false)
})
