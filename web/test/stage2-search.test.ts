import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { enrichKey, pickGaps, readEnrich, stage2Config, startEnrich, verifyLeads, type AskedCompany } from '../lib/search/stage2.ts'
import type { ListedCompany } from '../lib/search/company-base.ts'

const ON = { DAZL_STAGE2: '1', DAZL_STAGE2_URL: 'http://127.0.0.1:18905/', DAZL_STAGE2_TOKEN: 't'.repeat(32), DAZL_STAGE2_TEST_USERS: 'acct-test' }
const listed = (id: string, extra: Partial<ListedCompany> = {}): ListedCompany => ({ id, name: `Company ${id}`, category: null, website: `https://${id}.example.com/`, own_site: true, listed_email: null, listed_phone: null, address: null, city: 'Halifax', region: 'NS', country: 'CA', locations: 1, sources: [], ...extra })

test('stage 2 is off unless the flag, the worker address, the token and the test account are all set', () => {
  assert.equal(stage2Config('acct-test', {}), null)
  for (const missing of Object.keys(ON)) assert.equal(stage2Config('acct-test', { ...ON, [missing]: '' }), null, missing)
  assert.equal(stage2Config('acct-test', { ...ON, DAZL_STAGE2: 'true' }), null)
  assert.equal(stage2Config('acct-public', ON), null, 'public accounts never use the subscription')
  assert.equal(stage2Config('acct-public', { ...ON, DAZL_STAGE2_TEST_USERS: '*' }), null)
  assert.deepEqual(stage2Config('acct-test', ON), { url: 'http://127.0.0.1:18905', token: 't'.repeat(32) })
})

test('only the best companies with a website of their own are sent, never more than ten', () => {
  const rows = [listed('a'), listed('b', { own_site: false }), listed('c', { website: null }), ...Array.from({ length: 20 }, (_, i) => listed(`d${i}`))]
  assert.deepEqual(pickGaps(rows, 3).map(c => c.id), ['a', 'd0', 'd1'])
  assert.equal(pickGaps(rows, 500).length, 10)
  assert.deepEqual(Object.keys(pickGaps(rows, 1)[0]).sort(), ['city', 'country', 'id', 'name', 'region', 'website'])
})

test('the worker job is keyed by tenant and search, so one account never reads another account\'s run', () => {
  assert.match(enrichKey('A', 'job1'), /^[0-9a-f]{64}$/)
  assert.notEqual(enrichKey('A', 'job1'), enrichKey('B', 'job1'))
  assert.notEqual(enrichKey('A', 'job1'), enrichKey('A', 'job2'))
})

test('a worker that is down, refusing or talking nonsense is reported as unavailable and never throws', async () => {
  const cfg = { url: 'http://w', token: 'x' }, input = { key: 'k', tenant: 't', request: 'q', companies: pickGaps([listed('a')], 1) }
  for (const fetchImpl of [async () => { throw new Error('ECONNREFUSED') }, async () => new Response('no', { status: 500 }), async () => new Response('<html>'), async () => Response.json({ state: 'surprise' })] as unknown as typeof fetch[]) {
    assert.equal((await startEnrich(cfg, input, fetchImpl)).state, 'unavailable')
    assert.equal((await readEnrich(cfg, 'k', fetchImpl)).state, 'unavailable')
  }
  assert.equal((await startEnrich(cfg, input, (async () => new Response('', { status: 429 })) as typeof fetch)).state, 'busy')
  assert.equal((await readEnrich(cfg, 'k', (async () => new Response('', { status: 404 })) as typeof fetch)).state, 'none')
})

const COMPANY: AskedCompany = { id: 'a', name: 'Harbour Dental', website: 'https://harbourdental.example.com/', city: 'Halifax', region: 'NS', country: 'CA' }
const TEAM = 'https://harbourdental.example.com/team', NEWS = 'https://news.example.org/x'
const PAGES: Record<string, string> = {
  [TEAM]: '<html><script>var x="Dr. Ghost Person, Owner"</script><h2>Our team</h2><p>Dr. Jane Roe,<br> <b>Owner</b> and principal dentist.</p><a href="mailto:jane.roe@harbourdental.example.com">Email Jane</a><p>info@harbourdental.example.com</p></html>',
  [NEWS]: '<html><p>December 1, 2026</p><p>Harbour Dental is hiring a new dental hygienist.</p><p>Another firm: we opened a second clinic. jane@other.example.net</p></html>',
}
const read = async (url: string) => PAGES[url] ?? null
const lead = (over: object = {}) => ({ id: 'a',
  why_now: { summary: 'Hiring', date: '2026-12-01', date_as_written: 'December 1, 2026', quote: 'Harbour Dental is hiring a new dental hygienist.', url: NEWS },
  person: { name: 'Dr. Jane Roe', role: 'Owner', quote: 'Dr. Jane Roe, Owner and principal dentist.', url: TEAM },
  email: { address: 'jane.roe@harbourdental.example.com', url: TEAM }, ...over })
const check = (l: object, now = Date.parse('2026-12-23T00:00:00Z')) => verifyLeads([l], [COMPANY], { readPage: read, now })

test('fields proven by their own page are kept with quote and URL, and the email is marked as the person\'s', async () => {
  const [r] = await check(lead())
  assert.equal(r.company, 'Harbour Dental')
  assert.deepEqual(r.why_now, { summary: 'Hiring', quote: 'Harbour Dental is hiring a new dental hygienist.', url: NEWS, date: '2026-12-01' })
  assert.deepEqual(r.person, { name: 'Dr. Jane Roe', role: 'Owner', quote: 'Dr. Jane Roe, Owner and principal dentist.', url: TEAM })
  assert.deepEqual(r.email, { address: 'jane.roe@harbourdental.example.com', url: TEAM, belongs_to: 'person' })
})

test('a made-up quote, person, address or company is dropped', async () => {
  assert.deepEqual(await check(lead({ why_now: { summary: 's', quote: 'Harbour Dental raised ten million.', url: NEWS }, person: { name: 'Dr. Ghost Person', role: 'Owner', quote: 'Dr. Ghost Person, Owner', url: TEAM }, email: { address: 'ghost@harbourdental.example.com', url: TEAM } })), [])
  assert.deepEqual(await check(lead({ id: 'zzz' })), [], 'a company that was not sent')
  assert.deepEqual(await check(lead({ why_now: { summary: 's', quote: 'we opened a second clinic.', url: 'https://unreadable.example.org/' }, person: null, email: null })), [])
})

test('a proof page on another site must name the company, and another firm\'s address is refused', async () => {
  const other = { ...COMPANY, name: 'Northwind Legal', website: 'https://northwind.example.com/' }
  assert.deepEqual(await verifyLeads([lead({ person: null, email: { address: 'jane@other.example.net', url: NEWS } })], [other], { readPage: read }), [])
  const [r] = await check(lead({ email: { address: 'jane@other.example.net', url: NEWS } }))
  assert.equal(r.email, null)
})

test('a date that the page does not show, that disagrees with its words or lies ahead is left off', async () => {
  for (const why of [{ date: '2026-12-02', date_as_written: 'December 1, 2026' }, { date: '2026-11-15' }, { date: '2026-12-01', date_as_written: 'last week' }]) {
    const [r] = await check(lead({ why_now: { ...lead().why_now, date_as_written: '', ...why } }))
    assert.equal(r.why_now!.date, null, JSON.stringify(why))
  }
  const [r] = await check(lead(), Date.parse('2026-11-01T00:00:00Z'))
  assert.equal(r.why_now!.date, null)
})

test('a company inbox is labelled as the company\'s, not the person\'s', async () => {
  const [r] = await check(lead({ email: { address: 'info@harbourdental.example.com', url: TEAM } }))
  assert.equal(r.email!.belongs_to, 'company')
})

test('the seam cannot send or enrol anything', () => {
  for (const path of ['../lib/search/stage2.ts', '../app/api/scan/companies/enrich/route.ts']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /from ['"][^'"]*(outreach|sequence|mail|connector|crm)[^'"]*['"]/i, path)
  }
})
