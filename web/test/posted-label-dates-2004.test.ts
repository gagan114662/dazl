// #2004 (an undated lead in a replay of production leads, December 2026): a company's own job page carries no typed posting. It prints
// the posting's title as its one heading and "Date posted: <day>" right after it, and the lead cites that header as its claim. The
// check read the printed day but then dropped it, because a claim that names no hiring verb may not take a job page's day (#2250).
// A claim that is the page's own posting header is the posting, so it takes the day as "Job posting for <title>". A line of the
// company's boilerplate on the same page still takes no day. The company, title and wording are made up.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-12-24T12:00:00Z')
const PAGE = 'https://www.northwind.example/job/manager-of-customer-success/'
const title = 'Manager of Customer Success - Northwind'
const boilerplate = 'Northwind builds scheduling software for clinics across Canada.'
const header = (day: string) => `${title} Date posted: ${day} Manager of Customer Success Toronto, ON Apply Now`
const html = (day: string, { heading = `<h1>${title}</h1>`, extra = '', after = '' } = {}) => `<html><head><title>${title}</title></head><body>${heading}` +
  `<p>Date posted: ${day}</p><h2>Manager of Customer Success</h2><p>Toronto, ON</p><a href="/apply">Apply Now</a>${after}` +
  '<p>To apply, send your resume and a short note on your experience.</p>' +
  '<p>As our Manager of Customer Success, you will lead a small team that looks after the clinics we serve.</p>' +
  `<footer>${boilerplate}</footer>${extra}</body></html>`
const typed = (employer: string) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title,
  hiringOrganization: { '@type': 'Organization', name: employer }, datePosted: '2026-12-10' })}</script>`
const fetchOf = (body: string) => (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch
const lead = (quote: string, patch: Partial<DiscoveredLead> = {}): DiscoveredLead => ({
  company: 'Northwind', domain: 'northwind.example', signal: quote, signal_date: '2026-12-10', evidence_url: PAGE, evidence_quote: quote,
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', ...patch,
})

test('#2004 a company job page with no typed posting takes its printed "Date posted" day for a claim that is its own header', async () => {
  const good = await checkLead(lead(header('2026-12-10')), [], fetchOf(html('2026-12-10')), 5000, NOW)
  assert.deepEqual([good.proof, good.date, good.date_on_page, good.signal, good.evidence_quote],
    ['confirmed', '2026-12-10', true, 'Job posting for ' + title, header('2026-12-10')])
  const bare = await checkLead(lead(title, { signal_date: null }), [], fetchOf(html('2026-12-10')), 5000, NOW)
  assert.deepEqual([bare.date, bare.signal], ['2026-12-10', 'Job posting for ' + title], 'the title alone is the same header')
  for (const [quote, body, patch, why] of [
    [boilerplate, html('2026-12-10'), {}, 'a boilerplate line of the same page'],
    [header('2026-12-10'), html('2026-12-10', { heading: '<h1>Join our team</h1>' }), {}, 'a header the page does not head with'],
    [header('2026-12-10'), html('2026-12-10', { heading: `<h1>Join our team</h1><h1>${title}</h1>` }), {}, 'a page with a second heading'],
    [header('2026-12-10'), html('2026-12-10', { extra: '<h3>Account Executive</h3><p>Date posted: 2026-12-01</p>' }), {}, 'a page that prints a second posted day'],
    [header('2026-12-10'), html('2026-12-10'), { signal_date: '2026-12-01' }, 'a claim that names another day'],
    [header('2026-12-10'), html('2026-12-10'), { evidence_url: 'https://jobs.example.test/job/manager-of-customer-success/' }, 'a page on another website'],
    [header('2026-12-10'), html('2026-12-10', { extra: typed('Contoso') }), {}, 'a page whose typed posting names another employer'],
    [header('2026-12-10'), html('2026-12-10'), { signal: 'Manager of Customer Success in Toronto' }, 'a claim of its own that the header is cited for'],
    [`${title} Northwind opened a second office on 2026-12-10`, html('2026-12-10', { heading: `<h1>${title}</h1><p>Northwind opened a second office on 2026-12-10</p>` }), {},
      'a line that goes on past the heading to another event'],
    [`${header('2026-12-10')} Northwind raised its Series B in 2026`, html('2026-12-10', { after: '<p>Northwind raised its Series B in 2026</p>' }), {},
      'a header line that goes on to a year'],
  ] as const) {
    const other = await checkLead(lead(quote, patch), [], fetchOf(body), 5000, NOW)
    assert.deepEqual([other.date, other.signal], [null, 'signal' in patch ? patch.signal : quote], why)
  }
  const hiring = 'Now hiring: Manager of Customer Success - Northwind'
  const named = await checkLead(lead(hiring), [], fetchOf(html('2026-12-10', { heading: `<h1>${hiring}</h1>` })), 5000, NOW)
  assert.deepEqual([named.date, named.signal], ['2026-12-10', hiring], 'a header that already names hiring keeps its own wording')
})
