// #2550 step 4: the company base carries the SEC Form D filings ops/company_signals.py joined to its companies, and a search's lead rows
// show them as their dated reason. A company from the list is researched as before; once it is shown on its own proof with no day,
// its newest filing is read on SEC's own page for it and becomes its dated proof only when that page is the filing, names the company
// and prints the filing day. The filing page is SEC's real page for a real filing as dazl's page reader read it (2026-12-23), with the
// company's phone number replaced. The company's website and the requests are made up.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { SeenPage } from '../lib/discover/agent.ts'
import { discoveredLead } from '../lib/scan/runner.ts'
import { eventDayVerified } from '../lib/scan/scoreboard.ts'
import { companyPage } from '../lib/search/company-base.ts'
import { listedLead } from '../lib/search/hermes-search.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'

const filingPage = JSON.parse(readFileSync(new URL('./fixtures/form-d-filing-2550/filing-index.json', import.meta.url), 'utf8')) as { url: string; title: string; text: string; lined: string }
const accession = '0002170568-26-000001'
// One filing as the company base sends it with a company of a list (ops/company_base.py Base.signed).
const signal = { source: 'sec-form-d', id: accession, kind: 'funding', date: '2026-12-22', url: filingPage.url }
const home = 'https://www.1860llc.example/', team = 'https://www.1860llc.example/team'
const about = '1860 LLC is based at 495 Jackson Street in Oakland, California.'
const row = (signals: unknown[]): Record<string, unknown> => ({ id: 'ovt-1', name: '1860 LLC', category: 'property_management', website: home, own_site: true, listed_email: null,
  listed_phone: null, address: '495 Jackson St', city: 'Oakland', region: 'CA', country: 'US', locations: 1, sources: ['meta'], signals })

test('a company of the list carries the SEC filings joined to it, each on its own SEC page, newest first', async () => {
  const other = { ...signal, id: '0001193125-26-298515', kind: 'offering', date: '2026-08-04', url: 'https://www.sec.gov/Archives/edgar/data/1860160/000119312526298515/0001193125-26-298515-index.htm' }
  const [company] = (await companyPage('ab'.repeat(12), 0, 1, async () => Response.json({ rows: [row([signal, other,
    { ...signal, url: 'https://sec.example/Archives/edgar/data/2170568/000217056826000001/0002170568-26-000001-index.htm' },
    { ...signal, url: other.url }, { ...signal, source: 'news' }, { ...signal, date: '22/12/2026' }, { ...signal, kind: 'hiring' }])] })))!
  assert.deepEqual(company.filings, [{ id: accession, kind: 'funding', date: '2026-12-22', url: filingPage.url }, { id: other.id, kind: 'offering', date: '2026-08-04', url: other.url }],
    'a filing on another site, on another filing\'s page, from another source, with no ISO day or of an unknown kind is not taken')
  assert.deepEqual(listedLead(company).listed_filings, company.filings)
  const [plain] = (await companyPage('ab'.repeat(12), 0, 1, async () => Response.json({ rows: [{ ...row([]), signals: undefined }] })))!
  assert.deepEqual([plain.filings, listedLead(plain).listed_filings], [undefined, undefined], 'a company with no filing carries none')
})

async function research(t: TestContext, filingText: string | null, { now = '2026-12-23T15:00:00Z', brief = 'Property managers in Oakland, California', signals = [signal] }: { now?: string; brief?: string; signals?: unknown[] } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) })
  const [company] = (await companyPage('ab'.repeat(12), 0, 1, async () => Response.json({ rows: [row(signals)] })))!
  const record = { domain: '1860llc.example', evidence_url: home, evidence_quote: about, signal: about, signal_date: null, person: 'Rae Moss', title: 'Manager',
    person_source_url: team, email: 'rae.moss@1860llc.example', email_source_url: team, competitive_relation: 'end_buyer', why: 'Manages its own buildings.', status: 'complete' }
  const searched: string[][] = [], asked: string[] = [], read: string[] = []
  const lead = await researchBuyer(listedLead(company), { location: 'Oakland, CA', offer: 'Property maintenance', roles: ['Manager'], brief }, {
    initialEvidence: [{ url: home, title: '1860 LLC', text: about, page_age: null }, { url: team, title: 'Team | 1860 LLC', text: 'Our team. Rae Moss Manager rae.moss@1860llc.example', page_age: null }],
    ask: async () => ({ action: 'finish', record }),
    fitCheck: async prompt => { if (prompt.includes('\nREQUEST: ')) asked.push(prompt); return null },
    search: async queries => { searched.push(queries); return [] },
    read: async url => { read.push(url); return url === filingPage.url && filingText !== null ? { url, title: filingPage.title, text: filingText, lined: filingPage.lined, page_age: null } as SeenPage : null },
    mx: async () => false,
    publish: () => {},
  })
  return { lead, searched, asked, read }
}

// The check's own read of a page is refused, as busy sites do: what the reader read is what the check has.
test.beforeEach(t => {
  assert.ok('mock' in t)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }))
})

test('a company shown on what its own site says takes its newest SEC filing as its dated reason, and keeps its verified contact', async t => {
  const { lead, searched, asked, read } = await research(t, filingPage.text)
  assert.deepEqual(read, [filingPage.url])
  assert.deepEqual([searched.length, asked.length], [0, 0], 'no web search and no question to the model for a dated sign')
  assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_source, lead.date_on_page, lead.proof, lead.signal_seen],
    [filingPage.url, 'Form D - Notice of Exempt Offering of Securities', '2026-12-22', 'page', true, 'confirmed', true])
  assert.equal(lead.signal, 'Filed a Form D notice of an exempt offering of securities with the SEC')
  assert.deepEqual([lead.person, lead.email, lead.why], ['Rae Moss', 'rae.moss@1860llc.example', 'Manages its own buildings.'])
  // The lead row: the filing is its reason, dated on the page it cites, and counted as funding.
  const stored = discoveredLead(lead, Date.now())
  assert.deepEqual([stored.signal, stored.source_url, stored.event_date, stored.event_date_proof, stored.date_status, stored.signal_kind],
    [lead.signal, filingPage.url, '2026-12-22', 'page_bound', 'verified', 'raised_funding'])
  assert.ok(eventDayVerified({ ...stored, signal_kind: stored.signal_kind ?? null }, { now: new Date() }))
})

test('a filing page that is another filing, does not name the company or does not print the day leaves the lead on its own proof', async t => {
  const cases = [
    ['unread', null],
    ['another filing', filingPage.text.replaceAll(accession, '0002170568-26-000002')],
    ['another company', filingPage.text.replace('1860 LLC (Filer)', '1870 LLC (Filer)')],
    ['another day', filingPage.text.replace('Filing Date 2026-12-22 Accepted 2026-12-22 11:05:30 Documents 1 Effectiveness Date 2026-12-22', 'Filing Date 2026-12-21 Accepted 2026-12-21 11:05:30 Documents 1')],
    ['an amendment', filingPage.text.replace('Form D - Notice of Exempt Offering of Securities', 'Form D/A - Amendment to Notice of Exempt Offering of Securities')],
  ] as const
  for (const [what, text] of cases) {
    const { lead, searched } = await research(t, text)
    assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page], [home, about, null, false], what)
    assert.equal(searched.length, 1, `${what}: the dated-sign look on the web goes on as before`)
    assert.deepEqual([lead.person, lead.email], ['Rae Moss', 'rae.moss@1860llc.example'])
    t.mock.timers.reset()
  }
})

test('a filing older than the reason limit, or one the request does not ask for, is not read as the reason', async t => {
  const late = await research(t, filingPage.text, { now: '2028-01-05T15:00:00Z' })
  assert.deepEqual([late.read, late.lead.evidence_url, late.lead.date], [[], home, null])
  t.mock.timers.reset()
  const hiring = await research(t, filingPage.text, { brief: 'Property managers in Oakland, California that are hiring in the past 90 days' })
  assert.deepEqual([hiring.lead.evidence_url, hiring.lead.date], [home, null], 'a filing never stands in for the hiring the request asks for')
  t.mock.timers.reset()
  const none = await research(t, filingPage.text, { signals: [] })
  assert.deepEqual([none.read, none.lead.evidence_url, none.searched.length], [[], home, 1])
})
