// #2004 (an undated lead in a replay of production leads, December 2026): a company's own job page carries no typed posting. Its
// document title is "<role> - <company>"; its body prints "Date posted: <day>", then the role as its one heading, the place and an
// Apply link. The lead cites that header as its claim. The check read the printed day but then dropped it, because a claim that names
// no hiring verb may not take a job page's day (#2250). A claim that is the page's own posting header is the posting, so it takes the
// day as "Job posting for <role>". A line of the company's boilerplate on the same page still takes no day. The company and wording
// are made up; the page's shape is the real page's.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-12-24T12:00:00Z')
const PAGE = 'https://www.northwind.example/job/manager-of-customer-success/'
const role = 'Manager of Customer Success'
const title = `${role} - Northwind`
const boilerplate = 'Northwind builds scheduling software for clinics across Canada.'
const header = `${title} Date posted: 2026-12-10 ${role} Toronto, ON Apply Now`
const html = ({ heading = `<h1>${role}</h1>`, before = '', after = '', extra = '' } = {}) =>
  `<html><head><title>${title}</title></head><body>${before}<span>Date posted: 2026-12-10</span>${heading}<span>Toronto, ON</span>` +
  `<a href="/apply">Apply Now</a>${after}<p>To apply, send your resume and a short note on your experience.</p>` +
  `<p>As our ${role}, you will lead a small team that looks after the clinics we serve.</p><footer>${boilerplate}</footer>${extra}</body></html>`
const typed = (employer: string) => `<script type="application/ld+json">${JSON.stringify({ '@type': 'JobPosting', title: role,
  hiringOrganization: { '@type': 'Organization', name: employer }, datePosted: '2026-12-10' })}</script>`
const fetchOf = (body: string) => (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch
const lead = (quote: string, patch: { signal?: string, signal_date?: string | null, evidence_url?: string } = {}): DiscoveredLead => ({
  company: 'Northwind', domain: 'northwind.example', signal: quote, signal_date: null, evidence_url: PAGE, evidence_quote: quote, person: null,
  title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'job page', ...patch,
})

test('#2004 a company job page with no typed posting takes its printed "Date posted" day for a claim that is its own header', async () => {
  for (const [quote, signal_date] of [[header, null], [header, '2026-12-10'], [title, null], [role, null]] as const) {
    const good = await checkLead(lead(quote, { signal_date }), [], fetchOf(html()), 5000, NOW)
    assert.deepEqual([good.proof, good.date, good.date_on_page, good.signal, good.evidence_quote],
      ['confirmed', '2026-12-10', true, 'Job posting for ' + role, quote], `${quote.length} characters, claim day ${signal_date}`)
  }
  for (const [quote, body, patch, why] of [
    [boilerplate, html(), {}, 'a boilerplate line of the same page'],
    [`${title} Date posted: 2026-12-10 Join our team Toronto, ON Apply Now`, html({ heading: '<h1>Join our team</h1>' }), {},
      'a page whose heading is not the role its title names'],
    [header, html({ after: '<h1>Account Executive</h1>' }), {}, 'a page with a second heading'],
    [header, html({ extra: '<h3>Account Executive</h3><p>Date posted: 2026-12-01</p>' }), {}, 'a page that prints a second posted day'],
    [header, html(), { signal_date: '2026-12-01' }, 'a claim that names another day'],
    [header, html(), { evidence_url: 'https://jobs.example.test/job/manager-of-customer-success/' }, 'a page on another website'],
    [header, html({ extra: typed('Contoso') }), {}, 'a page whose typed posting names another employer'],
    [header, html(), { signal: `${role} in Toronto` }, 'a claim of its own that the header is cited for'],
    [`${title} Northwind opened a second office on 2026-12-10`, html({ before: '<p>Northwind opened a second office on 2026-12-10</p>' }), {},
      'a line that goes on past the title to another event'],
    [`${header} Northwind raised its Series B in 2026`, html({ after: '<p>Northwind raised its Series B in 2026</p>' }), {},
      'a header line that goes on to a year'],
  ] as const) {
    const other = await checkLead(lead(quote, patch), [], fetchOf(body), 5000, NOW)
    assert.deepEqual([other.date, other.signal], [null, 'signal' in patch ? patch.signal : quote], why)
  }
  const hiring = `${header} We are hiring`
  const named = await checkLead(lead(hiring), [], fetchOf(html({ after: '<p>We are hiring</p>' })), 5000, NOW)
  assert.deepEqual([named.date, named.signal], ['2026-12-10', hiring], 'a header that already names hiring keeps its own wording')
})
