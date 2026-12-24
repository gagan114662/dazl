import test from 'node:test'
import assert from 'node:assert/strict'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { checkLead, isShown, structuredDay, type CheckedLead } from '../lib/discover/check.ts'
import { dayOf, postingExpired } from '../lib/discover/ats-dates.ts'
import { closedJobEvidence } from '../lib/scan/closed-job.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { verifyBuyerEvidence } from '../lib/search/hermes-verify.ts'
import { earlyProof } from '../lib/search/buyer-research-agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// Anonymized public mirror from the December founder search. The text was
// still online, and the original posting day was well inside the age limit.
const now = new Date('2026-12-17T20:00:00Z')
const url = 'https://board.example/jobs/2074'
const title = 'GTM Account Executive | KYC Solutions'
const signal = 'Northwind is hiring a GTM Account Executive for KYC Solutions'
const lead: DiscoveredLead = {
  company: 'Northwind', domain: 'northwind.example', evidence_url: url, signal, evidence_quote: signal,
  signal_date: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null,
  email_source_url: null, confidence: 'high', why: 'Hiring',
}
const expired = {
  '@type': 'JobPosting', title, datePosted: '2026-10-09T09:46:34.000Z', validThrough: '2026-12-08T20:31:34.960Z',
}
const page = (nodes: unknown, extra = '') =>
  `<script type="application/ld+json">${JSON.stringify(nodes)}</script><h1>${title}</h1><p>${signal}.</p>${extra}`
const read = (body: string): typeof fetch => async () => new Response(body, { headers: { 'content-type': 'text/html' } })

// The board keeps the entire posting online without a structured deadline.
// The first heading is its status and the next heading is the posting title.
const detail = 'https://board.example/companies/northwind/jobs/account-executive'
const role = 'GTM Account Executive (all levels)'
const heading = `<title>${role} - Northwind Careers</title><header>${'Find work and browse opportunities. '.repeat(16)}</header>`
const notice = '<h1>Expired</h1><div>6 years ago</div>'
const posting = `<h1>${role}</h1><p>Full time.</p><p>${signal}.</p>${'<p>Company description and benefits.</p>'.repeat(100)}`
const archived = heading + '<main>' + notice + posting + '</main>'
const candidate = { signal, source_url: detail }

test('#2250 the visible expiry beside the main posting title survives HTML flattening and keeps its provenance', () => {
  const page = { ...htmlToText(archived), retrievedAt: 1900000000 }
  assert.deepEqual(closedJobEvidence(candidate, page), {
    sourceUrl: detail, marker: 'Expired 6 years ago', checkedAt: page.retrievedAt,
  })
})

test('#2250 a visible expiry invalidates the posting via direct discovery, a reader and the Hermes proof check', async () => {
  const page = { ...htmlToText(archived), url: detail, page_age: '1 day ago' }
  const seed: CheckedLead = {
    ...lead, evidence_url: detail, proof: 'unseen', proof_read_by: null, quote_on_page: false, signal_seen: false,
    date: null, date_on_page: false, date_source: null, page_age: null, claim_lacks: [],
  }
  const original = globalThis.fetch
  globalThis.fetch = read(archived)
  try {
    for (const checked of [
      await checkLead(seed, [], read(archived), 5000, now),
      await checkLead(seed, [page], read(archived), 5000, now),
      await verifyBuyerEvidence(seed, [page], { ...lead, evidence_url: detail }, now, { narrowQuote: true }),
    ]) {
      assert.deepEqual([checked.proof, isShown(checked), checked.date, checked.date_source, checked.email],
        ['gone', false, null, null, null])
    }
    assert.equal(await earlyProof(seed, page), null)
  } finally { globalThis.fetch = original }
})

test('#2250 an old posting elsewhere or a press article cannot close the main job', async () => {
  for (const [source, html] of [
    [detail, heading + '<h1>Related jobs</h1>' + notice + posting],
    [detail, heading + notice + '<h1>Different posting</h1>' + posting],
    [detail, heading + '<h1>' + role + '</h1><p>Posted December 12, 2026.</p><aside>' + notice + posting + '</aside>'],
    [detail, heading + '<p>A permit expired 6 years ago. The new leader has joined.</p>' + posting],
    [detail, heading + posting + notice + posting],
    ['https://board.example/press/new-leader', archived],
    ['https://board.example/companies/northwind/jobs', archived],
  ]) {
    assert.equal(closedJobEvidence({ ...candidate, source_url: source }, { ...htmlToText(html), retrievedAt: 1 }), null)
    const checked = await checkLead({ ...lead, evidence_url: source }, [], read(html), 5000, now)
    assert.equal(checked.proof, 'confirmed', source)
    assert.equal(isShown(checked), true)
  }
})

test('a dated but expired job cannot become a current signal from markup, a posted line or a reader', async () => {
  const markup = page(expired)
  assert.equal(structuredDay(markup, now, true, new URL(url)), null)
  const cases = [
    await checkLead(lead, [], read(markup), 5000, now),
    await checkLead(lead, [], read(page({ '@graph': [{ ...expired, url, datePosted: undefined }] }, '<p>Posted October 9, 2026</p>')), 5000, now),
    await checkLead(lead, [{ url, title, text: signal, page_age: '1 day ago' }], read(markup), 5000, now),
    await checkLead(lead, [], read(page({ '@type': 'WebPage', mainEntity: expired }, '<p>Posted 4 days ago</p>')), 5000, now),
  ]
  for (const checked of cases) {
    assert.deepEqual([checked.proof, isShown(checked), checked.date, checked.date_source, checked.date_on_page, checked.date_proof],
      ['gone', false, null, null, false, null])
  }
})

test('validThrough respects an offset, exact deadline and inclusive day. Bad values never close a job', () => {
  assert.equal(postingExpired('2026-12-17T15:00:00-05:00', now), true)
  assert.equal(postingExpired('2026-12-17T15:00:00.001-05:00', now), false)
  assert.equal(postingExpired('2026-12-16', now), true)
  for (const value of [null, '2026-12-17', '2026-02-30', 'yesterday', '2025-10-10 edited', '2026-12-01T99:03:00Z']) {
    assert.equal(postingExpired(value, now), false, String(value))
  }
})

test('board timestamps use the UTC day and reject a nonexistent calendar date', () => {
  assert.equal(dayOf('2026-11-07T22:56:39-05:00', now), '2026-11-08')
  assert.equal(dayOf('2026-11-07T23:56:39', now), '2026-11-07')
  assert.equal(dayOf('2026-02-30T12:00:00Z', now), null)
})

test('an expired related job cannot take down a current one, even with the same title', async () => {
  const other = { ...expired, url: url + '-other' }
  for (const value of [undefined, '2026-12-18', '2026-12-17']) {
    const own = { ...expired, url, datePosted: '2026-12-11', validThrough: value }
    const checked = await checkLead(lead, [], read(page([other, own])), 5000, now)
    assert.deepEqual([checked.proof, checked.date, checked.date_on_page_field], ['confirmed', '2026-12-11', 'JobPosting.datePosted'])
  }
  const onlyOther = await checkLead(lead, [], read(page(other)), 5000, now)
  assert.deepEqual([onlyOther.proof, onlyOther.date], ['confirmed', null])
  const sidebar = page({ ...expired, title: 'Different position' }, '<aside>Different position</aside>')
  const active = await checkLead(lead, [], read(sidebar), 5000, now)
  assert.deepEqual([active.proof, active.date], ['confirmed', null])
})

test('direct board evidence retains its record URL only for the exact job and supported role', async () => {
  const id = '0a1b2c3d-1111-2222-3333-444455556666'
  const posting = 'https://jobs.lever.co/northwind/' + id
  const api = 'https://api.lever.co/v0/postings/northwind/' + id
  const job = { id, text: title, createdAt: 1797008694465 }
  const check = (record: typeof job) => checkLead({ ...lead, evidence_url: posting }, [],
    async input => String(input) === api ? Response.json(record) : new Response(`<p>${signal}.</p>`), 5000, now)
  const valid = await check(job)
  assert.deepEqual([valid.date, valid.date_on_page, valid.date_proof, valid.date_record_url],
    ['2026-12-11', false, 'ats_structured', api])
  for (const other of [{ ...job, id: 'another' }, { ...job, text: 'Different position' }, { ...job, createdAt: now.getTime() + 86400000 }]) {
    const invalid = await check(other)
    assert.equal(invalid.date, null)
    assert.equal(invalid.date_proof ?? null, null)
    assert.equal(invalid.date_record_url ?? null, null)
  }
})

test('the exact title of a listed job carries the board date even without a hiring verb', async () => {
  const id = '0a1b2c3d-1111-2222-3333-444455556666'
  const posting = 'https://jobs.ashbyhq.com/northwind/' + id
  const api = 'https://api.ashbyhq.com/posting-api/job-board/northwind'
  const job = { id, title, publishedAt: '2026-12-11T15:00:00Z', isListed: true }
  const check = (text: string, record = job, quote = text) => checkLead(
    { ...lead, signal: text, evidence_quote: quote, evidence_url: posting },
    [{ url: posting, title, text: title + '. Northwind builds software. ' + text + '.', page_age: null }],
    async input => {
      if (String(input) !== api) throw new Error('only the posting record is available')
      return Response.json({ jobs: [record] })
    }, 5000, now)
  const valid = await check(title)
  assert.equal(isShown(valid), true)
  assert.deepEqual([valid.signal, valid.evidence_quote, valid.date, valid.date_on_page, valid.date_proof, valid.date_record_url],
    ['Job posting for ' + title, title, '2026-12-11', false, 'ats_structured', api])
  for (const other of [await check(title, { ...job, isListed: false }), await check(title, { ...job, id: 'different' }),
    await check(title, { ...job, title: 'Different position' }), await check('Funding for ' + title),
    await check('Northwind builds software', job, title)]) {
    assert.equal(other.date_proof ?? null, null)
    assert.ok(!other.signal.startsWith('Job posting for '))
  }
})

test('a board mention cannot date another employer or a conflicting job ID', async () => {
  const id = '0a1b2c3d-1111-2222-3333-444455556666'
  const posting = 'https://jobs.ashbyhq.com/northwind/' + id
  const api = 'https://api.ashbyhq.com/posting-api/job-board/northwind'
  const job = { jobUrl: posting, title, publishedAt: '2026-12-11T15:00:00Z', isListed: true }
  const check = (company: string, item: Record<string, unknown>, text = title) => checkLead(
    { ...lead, company, signal: text, evidence_quote: text, evidence_url: posting },
    [{ url: posting, title, text: title + '. Northwind builds software. Experience with Contoso required.', page_age: null }],
    async input => {
      if (String(input) !== api) throw new Error('only the board record is available')
      return Response.json({ jobs: [item] })
    }, 5000, now)
  for (const bad of [await check('Contoso', job), await check('Northwind', { ...job, id: 'different' }),
    await check('Northwind', { ...job, jobUrl: posting.replace('northwind', 'contoso') })]) {
    assert.equal(bad.date ?? null, null)
    assert.equal(bad.date_proof ?? null, null)
    assert.equal(bad.signal, title)
  }
  const quote = title.replace(' ', '\u00a0')
  const good = await check('Northwind', job, quote)
  assert.deepEqual([good.date, good.date_proof, good.evidence_quote], ['2026-12-11', 'ats_structured', quote])
})
