// #2550 step 5 (quality gate): a held-out sample of the lead base is judged by opening each company's real site - is it the right company,
// does a contact the base holds for it still work, does the base name a person the site names - and the rates are published per segment
// and country, as counts only. The site reader is the crawl's own (crawlSite), run for real; only the network is a table of pages.
// The dental clinic's home and contact pages are the real pages kept in test/fixtures/qsdc-1122 (a business's own public pages). The team
// page is written for this test with invented people, since a real person's name may not sit in this repository.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import type { Get } from '../lib/connectors/sitecrawl.ts'
import type { MxLookup } from '../lib/people/email-check.ts'
import { judgeCompany, rates, ratesTable, readSiteWith, type HeldOutCompany, type Judged } from '../lib/people/held-out.ts'

const fixture = (f: string) => gunzipSync(readFileSync(new URL(`./fixtures/qsdc-1122/${f}`, import.meta.url))).toString('utf8')
const CLINIC: Record<string, string> = { '/robots.txt': readFileSync(new URL('./fixtures/qsdc-1122/robots.txt', import.meta.url), 'utf8'), '/': fixture('home-box.html.gz'), '/contact': fixture('contact-box.html.gz') }
const TEAM_HOME = '<html><head><title>Northquay Supply</title></head><body><h1>Northquay Supply</h1><p>Industrial fasteners and fittings for contractors across the region since 1998, with next-day delivery from our own warehouse.</p><a href="/team">Our team</a></body></html>'
const TEAM = '<html><body><h1>Our team</h1><article><h2>Dana Reyes</h2><p>Purchasing Director</p><a href="mailto:dana.reyes@northquay-supply.example">dana.reyes@northquay-supply.example</a><table><tr><td>Phone</td><td>Fax</td></tr><tr><td>020 7946 0958</td><td>020 7946 0959</td></tr></table></article></body></html>'
const SITES: Record<string, Record<string, string>> = {
  'qsdc.ca': CLINIC,
  'northquay-supply.example': { '/robots.txt': 'User-agent: *\nAllow: /', '/': TEAM_HOME, '/team': TEAM },
  'northquay-trade.example': { '/robots.txt': 'User-agent: *\nAllow: /', '/': TEAM_HOME.replace('<a href="/team">Our team</a>', '<p>Orders: <a href="mailto:dana.reyes@northquay-trade.example">dana.reyes@northquay-trade.example</a></p><p>Order no. 1207946095812, 2020 - 2021</p>') },
}
const opened: string[] = []
const get: Get = async url => {
  const u = new URL(url), site = SITES[u.hostname.replace(/^www\./, '')]
  opened.push(u.hostname + u.pathname)
  if (!site) return null
  const body = site[u.pathname]
  return body === undefined ? { status: 404, body: '', finalUrl: url } : { status: 200, body, finalUrl: url }
}
const read = readSiteWith(get, 0)
const MAIL: MxLookup = async d => [{ exchange: `mx1.${d}`, priority: 10 }]
const AT = 1_798_041_600
const LISTING = 'overture 2026-12-16.0 listing'
const company = (o: Partial<HeldOutCompany>): HeldOutCompany => ({ company_id: 'c1', name: 'Queen Street Dental Centre', website: 'https://www.qsdc.ca/', country: 'CA', segment: 'health_and_medical', contacts: [], ...o })
const verdicts = (j: Judged) => [j.right_company, j.working_contact, j.named_person]

test('#2550 the real clinic site: it names the company, the listed phone is printed on it, and nobody is named', async () => {
  const j = await judgeCompany(company({ contacts: [{ phone: '+1 416-469-5261', source: LISTING, seen_at: AT }] }), read, MAIL, () => AT)
  assert.deepEqual(verdicts(j), ['pass', 'pass', 'fail'])
  assert.equal(j.judged_at, AT)
  assert.ok(j.pages >= 2, `home and contact page read, saw ${j.pages}`)
})

test('#2550 a listing that points at another company\'s site is the wrong company', async () => {
  const j = await judgeCompany(company({ name: 'Harbour Hotel', contacts: [{ phone: '+1 416-469-5261', source: LISTING, seen_at: AT }] }), read, MAIL, () => AT)
  assert.equal(j.right_company, 'fail')
})

test('#2550 a listed email works only when the site prints it; no contact at all, or another number, is not a working contact', async () => {
  assert.deepEqual(verdicts(await judgeCompany(company({ contacts: [{ email: 'info@qsdc.ca', source: LISTING, seen_at: AT }] }), read, MAIL, () => AT)), ['pass', 'pass', 'fail'], 'the clinic prints this desk on its contact page')
  assert.deepEqual(verdicts(await judgeCompany(company({ contacts: [{ email: 'bookings@qsdc.ca', source: LISTING, seen_at: AT }] }), read, MAIL, () => AT)), ['pass', 'fail', 'fail'], 'an address the site does not print')
  assert.deepEqual(verdicts(await judgeCompany(company({ contacts: [] }), read, MAIL, () => AT)), ['pass', 'fail', 'fail'])
  assert.deepEqual(verdicts(await judgeCompany(company({ contacts: [{ phone: '+1 416-555-0199', source: LISTING, seen_at: AT }] }), read, MAIL, () => AT)), ['pass', 'fail', 'fail'], 'another number is not this one')
  const gb = { name: 'Northquay Supply', country: 'GB', segment: 'business_to_business', contacts: [{ phone: '+44 20 7946 0958', source: LISTING, seen_at: AT }] }
  assert.equal((await judgeCompany(company({ ...gb, website: 'https://northquay-supply.example' }), read, MAIL, () => AT)).working_contact, 'pass', 'printed with its trunk prefix, beside the fax number')
  assert.equal((await judgeCompany(company({ ...gb, website: 'https://northquay-trade.example' }), read, MAIL, () => AT)).working_contact, 'fail', 'its digits only inside a longer number')
})

test('#2550 a named person counts only when the base holds their own address and the site prints their name', async () => {
  const site = { name: 'Northquay Supply', website: 'https://northquay-supply.example', country: 'GB', segment: 'business_to_business' }
  const own = { email: 'dana.reyes@northquay-supply.example', person: 'Dana Reyes', source: 'https://northquay-supply.example/team', seen_at: AT }
  assert.deepEqual(verdicts(await judgeCompany(company({ ...site, contacts: [own] }), read, MAIL, () => AT)), ['pass', 'pass', 'pass'])
  assert.deepEqual(verdicts(await judgeCompany(company({ ...site, contacts: [{ ...own, person: 'Sam Okoro', email: 'sam.okoro@northquay-supply.example' }] }), read, MAIL, () => AT)), ['pass', 'fail', 'fail'], 'a person the site does not name')
  assert.deepEqual(verdicts(await judgeCompany(company({ ...site, contacts: [{ ...own, person: null }] }), read, MAIL, () => AT)), ['pass', 'pass', 'fail'], 'the address alone names nobody')
  const trade = { ...site, website: 'https://northquay-trade.example', contacts: [{ ...own, email: 'dana.reyes@northquay-trade.example' }] }
  assert.deepEqual(verdicts(await judgeCompany(company(trade), read, MAIL, () => AT)), ['pass', 'pass', 'fail'], 'the site prints the address but never the name')
  const noMail = await judgeCompany(company({ ...site, website: 'https://northquay-supply.example', contacts: [{ ...own }] }), read, async () => [{ exchange: '', priority: 0 }], () => AT)
  assert.equal(noMail.working_contact, 'fail', 'printed, but its domain takes no mail')
})

test('#2550 a site that cannot be read, or no website, is unknown on every count, never a pass or a fail', async () => {
  assert.equal((await judgeCompany(company({ contacts: [] }), read, MAIL, () => AT)).unread, undefined, 'a site that was read carries no reason')
  opened.length = 0
  const gone = await judgeCompany(company({ website: 'https://gone-away.example/', contacts: [{ phone: '+1 416-469-5261', source: LISTING, seen_at: AT }] }), read, MAIL, () => AT)
  assert.deepEqual([...verdicts(gone), gone.unread], ['unknown', 'unknown', 'unknown', 'robots_unreachable'])
  const none = await judgeCompany(company({ website: null }), read, MAIL, () => AT)
  assert.deepEqual([...verdicts(none), none.unread], ['unknown', 'unknown', 'unknown', 'no_website'])
  assert.ok(opened.every(p => p.startsWith('gone-away.example')), 'only the company\'s own site is opened')
})

test('#2550 the rates are passes over judged companies for each segment and country, and the published table holds counts only', () => {
  const j = (segment: string, country: string, v: [string, string, string], id: string): Judged => ({ company_id: id, segment, country, right_company: v[0], working_contact: v[1], named_person: v[2], pages: 2, judged_at: AT } as Judged)
  const rows = [
    j('health_and_medical', 'CA', ['pass', 'pass', 'fail'], 'a'), j('health_and_medical', 'CA', ['fail', 'fail', 'fail'], 'b'), j('health_and_medical', 'CA', ['unknown', 'unknown', 'unknown'], 'c'),
    j('food_and_drink', 'DE', ['pass', 'pass', 'pass'], 'd'),
  ]
  const cells = rates(rows)
  assert.deepEqual(cells.map(c => [c.segment, c.country, c.companies, c.read, c.right_company, c.working_contact, c.named_person]), [
    ['food_and_drink', 'DE', 1, 1, 1, 1, 1],
    ['health_and_medical', 'CA', 3, 2, 1, 1, 0],
    ['all', 'all', 4, 3, 2, 2, 1],
  ])
  const table = ratesTable(cells)
  assert.match(table, /\| health_and_medical \| CA \| 3 \| 2 \| 1 \(50%\) \| 1 \(50%\) \| 0 \(0%\) \|/)
  assert.match(table, /\| all \| all \| 4 \| 3 \| 2 \(67%\) \| 2 \(67%\) \| 1 \(33%\) \|/)
  assert.doesNotMatch(table, /@|https?:/)
})
