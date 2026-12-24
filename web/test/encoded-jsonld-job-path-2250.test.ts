// #2250 / #2004: two real misses found on recorded search pages (toronto-dental-expanding and austin-saas-sales-hiring, 2026-12-22).
//   1. A job board wrote its JSON-LD script type as application/ld&#x2B;json (the "+" as an entity). A browser reads that as the same
//      type; dazl skipped the block, so the posting's own datePosted was never read.
//   2. A posting at /job/<slug>/<id> on a board dazl has no host rule for was not treated as a hiring page.
// No date may be invented: a posting whose own markup says it closed stays undated, as with any other expired hiring proof.
import test from 'node:test'
import assert from 'node:assert/strict'
import { jsonLdBodies } from '../lib/page-markup.ts'
import { checkLead, structuredDay } from '../lib/discover/check.ts'
import { isDiscoveryHiringLead } from '../lib/scan/timing-proof.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-11-26T12:00:00Z')
const URL_ = 'https://jobs.example-board.test/job/internal-sales-director/11241082'
const node = (patch: Record<string, unknown> = {}) => JSON.stringify({
  '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Internal Sales Director', directApply: 'False',
  hiringOrganization: { '@type': 'Organization', name: 'Northwind' }, datePosted: '2026-11-10', validThrough: '2026-12-10T21:16:01+00:00', ...patch,
})
const page = (type: string, body: string) => `<h1>Internal Sales Director</h1><script type="${type}">\n${body}\n</script><p>Northwind is hiring an Internal Sales Director.</p>`
const fetchOf = (body: string) => (async () => new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch
const lead = (): DiscoveredLead => ({
  company: 'Northwind', domain: null, signal: 'Internal Sales Director', signal_date: null, evidence_url: URL_, evidence_quote: 'Internal Sales Director',
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'recorded page shape',
})

test('#2250 JSON-LD whose script type spells the plus as an entity is read like any other', () => {
  for (const type of ['application/ld+json', 'application/ld&#x2B;json', 'application/ld&#x2b;json', 'application/ld&#43;json', 'application/ld&plus;json']) {
    assert.deepEqual([...jsonLdBodies(page(type, '{"a":1}'))].map(s => s.trim()), ['{"a":1}'], type)
  }
  assert.deepEqual([...jsonLdBodies(page('application/json', '{"a":1}'))], [], 'a plain JSON script is not structured data')
})

test('#2250 an open posting in entity-typed JSON-LD gives the posting day', () => {
  const s = structuredDay(page('application/ld&#x2B;json', node()), NOW, true, new URL(URL_))
  assert.deepEqual([s?.day, s?.field], ['2026-11-10', 'JobPosting.datePosted'])
})

test('#2250 a posting that never carried a typed date is not given one', () => {
  assert.equal(structuredDay(page('application/ld&#x2B;json', node({ datePosted: undefined })), NOW, true, new URL(URL_)), null)
})

test('#2250 a /job/ path is a hiring page; a blog path is not', () => {
  const l = (evidence_url: string) => ({ signal: 'Northwind', evidence_url })
  assert.equal(isDiscoveryHiringLead(l(URL_)), true)
  assert.equal(isDiscoveryHiringLead(l('https://example-board.test/blog/job-market-notes')), false)
  assert.equal(isDiscoveryHiringLead(l('https://example-board.test/jobless-claims')), false)
})

test('#2250 through checkLead: an open /job/ posting is dated from its own markup, a closed one stays undated', async () => {
  const read = (patch: Record<string, unknown>) => checkLead(lead(), [{ url: URL_, title: 'Internal Sales Director', text: 'Northwind\nInternal Sales Director', page_age: null }],
    fetchOf(page('application/ld&#x2B;json', node(patch))), 5_000, NOW)
  const open = await read({})
  assert.equal(open.date, '2026-11-10')
  assert.equal(open.date_on_page, true)
  assert.equal(open.date_on_page_field, 'JobPosting.datePosted')
  const closed = await read({ validThrough: '2026-11-15T22:12:41+00:00' })
  assert.equal(closed.date, null, 'the markup says the posting closed; no date is shown for it')
  assert.equal(closed.date_on_page, false)
})
