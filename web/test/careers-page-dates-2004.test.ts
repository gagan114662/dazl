// #2004, company careers pages (the slice after the job-board stack): a careers posting page on the company's own domain usually carries
// its posting as a typed JobPosting node, but it also carries the "related jobs" rail, which is a JobPosting node or two for OTHER
// postings. Two misses follow from that, and both lose a real date:
//   1. the rail's node can come first, so the page's own node is never looked at;
//   2. the page then holds more than one posting, so the single-posting rule refuses the node that names this page.
// Neither may invent a date: a node that does not name this page and whose title the page does not print is still refused.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkLead, datesThisPosting, structuredDay } from '../lib/discover/check.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-11-26T12:00:00Z')
const PAGE = 'https://careers.example.test/jobs/sales-development-representative'
const page = (blocks: string[], text: string) => blocks.map(b => `<script type="application/ld+json">${b}</script>`).join('\n') + `\n<p>${text}</p>`
const fetchOf = (body: string) => (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch
const lead = (signal: string, quote: string): DiscoveredLead => ({
  company: 'Northwind', domain: null, signal, signal_date: null, evidence_url: PAGE, evidence_quote: quote, person: null, title: null,
  person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'careers page',
})
const posting = (url: string, day: string, title: string) => JSON.stringify({
  '@context': 'https://schema.org', '@graph': [{ '@type': 'JobPosting', title, url, datePosted: day, hiringOrganization: { '@type': 'Organization', name: 'Northwind' } }],
})
const rail = (id: string, day: string) => JSON.stringify({ '@context': 'https://schema.org', '@type': 'JobPosting', title: `Other job ${id}`, url: `https://careers.example.test/jobs/${id}`, datePosted: day })

test('#2004 careers page: the posting node that names this page dates it, even with a related-jobs rail on the same page', () => {
  const html = page([posting(PAGE, '2026-11-12', 'Sales Development Representative'), rail('account-executive', '2026-11-20'), rail('support-lead', '2026-11-21')], 'Sales Development Representative. We are hiring.')
  const s = structuredDay(html, NOW, true, new URL(PAGE))
  assert.deepEqual([s?.day, s?.field], ['2026-11-12', 'JobPosting.datePosted'], 'the page’s own posting, not the rail')
  assert.equal(datesThisPosting(s!, 'Sales Development Representative. We are hiring.', new URL(PAGE)), true, 'naming this page is enough, whatever else the page carries')
})

test('#2004 careers page: a rail node that comes first does not shadow the posting that names this page', () => {
  const html = page([rail('account-executive', '2026-11-20'), posting(PAGE, '2026-11-12', 'Sales Development Representative')], 'Sales Development Representative. We are hiring.')
  assert.equal(structuredDay(html, NOW, true, new URL(PAGE))?.day, '2026-11-12')
})

test('#2004 careers page: no fabrication - a node naming another page, with a title this page does not print, gives no day', () => {
  const html = page([rail('account-executive', '2026-11-20'), rail('support-lead', '2026-11-21')], 'Open roles at Northwind.')
  const s = structuredDay(html, NOW, true, new URL(PAGE))
  assert.equal(datesThisPosting(s!, 'Open roles at Northwind.', new URL(PAGE)), false)
  const lone = structuredDay(page([rail('account-executive', '2026-11-20')], 'Open roles at Northwind.'), NOW, true, new URL(PAGE))!
  assert.equal(datesThisPosting(lone, 'Open roles at Northwind.', new URL(PAGE)), false, 'a lone rail node with no printed title is not this posting either')
})

test('#2004 careers page: a page with no typed posting stays undated rather than borrowing a neighbour or the rail', async () => {
  const html = page([rail('account-executive', '2026-11-20')], 'Sales Development Representative. We are hiring.')
  const checked = await checkLead(lead('Northwind is hiring Sales Development Representatives', 'We are hiring'), [], fetchOf(html), 5_000, NOW)
  assert.equal(checked.date_source === 'page' && checked.date === '2026-11-20', false, 'the rail’s day is never this lead’s day')
})

test('#2004 careers page end to end: the rail does not stop the page’s own typed day from dating the lead', async () => {
  const text = 'Northwind careers. Sales Development Representative. We are hiring Sales Development Representatives now.'
  const html = page([rail('account-executive', '2026-11-20'), posting(PAGE, '2026-11-12', 'Sales Development Representative')], text)
  const checked = await checkLead(lead('Northwind is hiring Sales Development Representatives', 'We are hiring Sales Development Representatives now'), [], fetchOf(html), 5_000, NOW)
  assert.equal(checked.proof, 'confirmed')
  assert.equal(checked.date, '2026-11-12')
  assert.equal(checked.date_on_page, true)
})

test('#2004 careers page: a rail node on the same path but a different posting (query) does not date the lead', () => {
  const url = 'https://careers.example.test/jobs?posting=sdr'
  const own = JSON.stringify({ '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Sales Development Representative', url, datePosted: '2026-11-12' })
  const other = JSON.stringify({ '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Account Executive', url: 'https://careers.example.test/jobs?posting=ae', datePosted: '2026-11-20' })
  const body = page([other, own], 'Sales Development Representative. Account Executive. We are hiring.')
  const s = structuredDay(body, NOW, true, new URL(url))
  assert.equal(s?.day, '2026-11-12', "the page's own posting, not the same-path rail node")
  assert.equal(datesThisPosting(s!, 'Sales Development Representative. Account Executive. We are hiring.', new URL(url)), true)
})

test('#2250 a related job with the same printed title cannot date a different posting', async () => {
  const quote = 'Northwind is hiring a Sales Development Representative.'
  const body = page([posting(PAGE + '-other', '2026-11-20', 'Sales Development Representative')], quote)
  const checked = await checkLead(lead(quote, quote), [], fetchOf(body), 5_000, NOW)
  assert.equal(checked.signal_seen, true)
  assert.equal(checked.date, null)
})

test('#2250 a printed vacancy title on a detail page keeps its own typed date without needing a verb or a particular URL', async () => {
  const title = 'Regional Partnerships Associate'
  const url = 'https://board.example.test/p/782'
  const record = {
    '@type':'JobPosting', title, hiringOrganization:{ '@type':'Organization', name:'Northwind' },
    datePosted:'2026-11-20', validThrough:'2026-12-01',
  }
  const read = (patch:Record<string,unknown> = {}, heading = title, extra = '', day: string | null = null) => {
    const markup = '<h1>' + heading + '</h1>' + page([JSON.stringify({...record,...patch})], 'Northwind ' + title) + extra
    return checkLead({...lead(title,title),evidence_url:url,signal_date:day}, [
      {url, title, text:'Northwind\n' + title, page_age:null},
    ], fetchOf(markup), 5000, NOW)
  }
  const good = await read()
  assert.equal(good.proof,'confirmed')
  assert.equal(good.date,'2026-11-20')
  assert.equal(good.date_on_page_field,'JobPosting.datePosted')
  assert.equal(good.evidence_quote,title)
  assert.equal(good.signal,'Job posting for ' + title)
  for (const other of [
    {hiringOrganization:{name:'Other company'}}, {hiringOrganization:null}, {title:'Senior ' + title},
    {datePosted:'2026-12-20'}, {datePosted:'2026-02-29'}, {url:url+'0'}, {validThrough:'2026-11-22'},
  ]) assert.equal((await read(other)).date,null)
  assert.equal((await read({},'News')).date,null)
  const hidden = '<template><h1>' + title + '</h1></template>' + page([JSON.stringify(record)], 'Northwind ' + title)
  assert.equal((await checkLead({...lead(title,title),evidence_url:url}, [
    {url,title,text:'Northwind ' + title,page_age:null},
  ],fetchOf(hidden),5000,NOW)).date,null)
  assert.equal((await read({},title,'<h1>Another opening</h1>')).date,null)
  assert.equal((await read({},title,page([JSON.stringify({...record,datePosted:'2026-11-15'})],title))).date,null)
  assert.equal((await read({},title,'','2026-11-07')).date,null)
})

// #2608 (live funded-SaaS search, 1bba17f1): a job board's posting named its employer with a legal suffix ("<Name> Inc.") and the lead
// named the company without it, so a posting printed and typed for that very company lost its day.
test('#2608 a posting whose employer carries a legal suffix the lead leaves out keeps its typed day; a longer name does not', async () => {
  const title = 'Regional Partnerships Associate'
  const url = 'https://board.example.test/p/782'
  const read = (employer: string) => {
    const record = { '@type': 'JobPosting', title, hiringOrganization: { '@type': 'Organization', name: employer }, datePosted: '2026-11-20' }
    return checkLead({ ...lead(title, title), evidence_url: url }, [{ url, title, text: 'Northwind\n' + title, page_age: null }],
      fetchOf('<h1>' + title + '</h1>' + page([JSON.stringify(record)], 'Northwind ' + title)), 5000, NOW)
  }
  for (const employer of ['Northwind Inc.', 'Northwind, Inc.', 'Northwind Ltd']) {
    const same = await read(employer)
    assert.deepEqual([same.date, same.signal], ['2026-11-20', 'Job posting for ' + title], employer)
  }
  for (const employer of ['Northwind Capital Inc.', 'Northwind Labs', 'Contoso Inc.']) assert.equal((await read(employer)).date, null, employer)
})

// #2608 (live funded-SaaS search, 1bba17f1): a job board printed the posting's day in its text as well as in its typed posting, so the
// day was read from the text first, the bare title was never bound to its posting, and the title alone (no hiring verb) lost the day.
test('#2608 a bare vacancy title keeps the day its page prints when the sole posting for this company states the same day', async () => {
  const title = 'Regional Partnerships Associate'
  const url = 'https://board.example.test/jobs/regional-partnerships-associate-782'
  const read = (printed: string, typed = '2026-11-20', employer = 'Northwind Inc.', heading = title) => {
    const record = { '@type': 'JobPosting', title, url, hiringOrganization: { '@type': 'Organization', name: employer }, datePosted: typed }
    const visible = 'Northwind\n' + title + '\nPosted ' + printed
    return checkLead({ ...lead(title, title), evidence_url: url }, [{ url, title, text: visible, page_age: null }],
      fetchOf('<h1>' + heading + '</h1><p>Posted ' + printed + '</p>' + page([JSON.stringify(record)], 'Northwind ' + title)), 5000, NOW)
  }
  const good = await read('November 20, 2026')
  assert.deepEqual([good.date, good.signal, good.evidence_quote], ['2026-11-20', 'Job posting for ' + title, title])
  for (const [printed, typed, employer, heading] of [
    ['November 20, 2026', '2026-11-18', 'Northwind Inc.', title], ['November 20, 2026', '2026-11-20', 'Contoso Inc.', title],
    ['November 20, 2026', '2026-11-20', 'Northwind Inc.', 'Another opening'],
  ]) {
    const other = await read(printed, typed, employer, heading)
    assert.deepEqual([other.date, other.signal], [null, title], `${typed} ${employer} ${heading}`)
  }
})
