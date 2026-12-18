import test from 'node:test'
import assert from 'node:assert/strict'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { checkLead, isShown, structuredDay } from '../lib/discover/check.ts'
import { dayOf, postingExpired } from '../lib/discover/ats-dates.ts'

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
