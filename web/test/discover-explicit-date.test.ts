import test from 'node:test'
import assert from 'node:assert/strict'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const now = new Date('2026-11-26T12:00:00Z')
const funding = 'Northwind raised $5 million on November 18, 2026.'
const offline = async () => new Response('', { status: 404 })

async function check(quote: string, page = quote, signal = 'Northwind raised $5 million', supplied: string | null = null) {
  const url = 'https://northwind.example/announcement'
  const lead: DiscoveredLead = {
    company: 'Northwind', domain: 'northwind.example', signal, signal_date: supplied,
    evidence_url: url, evidence_quote: quote, person: null, title: null, person_source_url: null,
    linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'Expansion',
  }
  return checkLead(lead, [{ url, title: null, page_age: null, text: page }], offline, 100, now)
}

test('a funding announcement can prove its own event date when the proposed lead omitted it', async () => {
  const lead = await check(funding)
  assert.equal(lead.signal_seen, true)
  assert.equal(lead.date, '2026-11-18')
  assert.equal(lead.date_source, 'page')
  assert.equal(lead.date_on_page, true)
  assert.equal(lead.email, null)
  const expansion = 'Northwind expanded into Europe on November 18, 2026.'
  const other = await check(expansion, expansion, 'Northwind expanded into Europe')
  assert.equal(other.date, '2026-11-18')
})

test('never borrow a date from another event, a missing quote, a job, or a different day supplied by the model', async () => {
  const other = 'Northwind raised $5 million. A different company expanded on November 18, 2026.'
  for (const result of [
    await check(other), await check(funding, other),
    await check(funding, funding, 'Northwind opened a new office'),
    await check(funding, funding, 'Northwind raised $5 million', '2026-11-17'),
    await check('Northwind hired a sales manager on November 18, 2026.', undefined, 'Hiring a sales manager'),
    await check('Northwind raised $5 million on November 18, 2024.'),
    await check('Northwind raised $5 million on December 18, 2026.'),
    await check(funding, 'Previously, ' + funding),
    await check(funding, 'Northwind raised $5 million on November 18, 2026 according to an unverified report.'),
    await check('Northwind raised $5 million on November 18, 2026 and expanded on November 20, 2026.'),
  ]) assert.equal(result.date, null)
})

test('a leading day must introduce the company’s own single event', async () => {
  const quote = 'On November 18, 2026, Northwind raised $5 million.'
  assert.equal((await check(quote)).date, '2026-11-18')
  for (const other of [
    'November 18, 2026, Northwind raised $5 million.',
    'Published on November 18, 2026, Northwind raised $5 million.',
    'On November 18, 2026, investors in Northwind raised $5 million.',
    'On November 18, 2026, Northwind raised $5 million and expanded.',
    'On November 18, 2026, Northwind raised $5 million on November 17, 2026.',
    'On November 18, 2026, Northwind raised $5 million?',
    'On 11/10/2026, Northwind raised $5 million.',
    'On November 18, 2026, Northwind raised $5 million last year.',
  ]) assert.equal((await check(other)).date, null, other)
  assert.equal((await check(quote, 'Published ' + quote)).date, null)
  assert.equal((await check(quote, quote, 'Northwind raised $5 million', '2026-11-17')).date, null)
})

test('day-first opening reports can state a past event without a comma after the year', async () => {
  // The day-first form in the DATES discovery fixtures. Date only an event that already happened.
  const report = 'On 14 October 2026 Northwind opened its second clinic downtown.'
  const signal = 'Northwind opened its second clinic downtown'
  const verified = await check(report, report, signal)
  assert.equal(verified.date, '2026-10-14')
  assert.equal(verified.date_on_page, true)
  assert.equal(verified.signal_seen, true)
  for (const other of [
    'Published on 14 October 2026 Northwind opened its second clinic downtown.',
    'On 14 October 2026 a partner of Northwind opened its second clinic downtown.',
    'On 14 October 2026 Northwind opened its second clinic downtown and hired staff.',
    'On 14 October 2026 Northwind opened its second clinic downtown on 13 October 2026.',
    'On 14 October 2026 Northwind opened its second clinic downtown?',
    'On 10/11/2026 Northwind opened its second clinic downtown.',
  ]) assert.equal((await check(other, other, signal)).date, null, other)
  const planned = 'On 14 October 2026 Northwind will open its second clinic downtown.'
  assert.equal((await check(planned, planned, 'Northwind will open its second clinic downtown')).date, null)
})
