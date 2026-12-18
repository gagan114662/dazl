import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { companyRouteRow, crawlJob, extractContacts, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { visibleLeadChannels } from '../lib/outreach/company-phone-visibility.ts'
import { displayedCompanyPhones } from '../lib/scan/displayed-company-phones.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { createJob } from '../lib/scan/store.ts'

const host = 'forestcare.example'
const origin = 'https://' + host
const url = origin + '/contact'
const phone = '+1 416 555 0123'
const link = '<a href="tel:' + phone + '">' + phone + '</a>'
const ld = (v: unknown) => '<script type="application/ld+json">' + JSON.stringify(v) + '</script>'
const main = (body: string) => extractContacts(body, url, host).filter(row => row.label === 'Company main line')
const org = { '@type': 'MedicalBusiness', url: origin + '/', telephone: phone }

test('the same number gains main-line proof from a later labelled citation without duplicating it', () => {
  assert.deepEqual(main(link), [])
  assert.deepEqual(main('office@forestcare.example ' + link), [])
  for (const proof of [ld(org), ld({ ...org, '@type': ['ProfessionalService'] }),
    '<p>Office phone: ' + phone + '</p>', '<p>Reception ' + link + '</p>']) {
    assert.deepEqual(main(link + proof).map(row => [row.value, row.url]), [[phone, url]])
  }
  const busy = 'hello@forestcare.example info@forestcare.example sales@forestcare.example team@forestcare.example office@forestcare.example ' +
    '<a href="tel:+14165550100">+14165550100</a><p>Reception ' + link + '</p>'
  assert.equal(extractContacts(busy, url, host).length, 6)
  assert.equal(main(busy)[0]?.value, phone)
})

test('an unrelated company, a personal line and a restricted desk cannot supply business phone proof', () => {
  for (const entry of [
    { ...org, url: 'https://unrelated.example/' }, { ...org, '@type': ['Person', 'Organization'] },
    { ...org, url: origin + '/customers/other' }, { ...org, telephone: null, contactPoint: { url: 'https://other.example/', telephone: phone } },
    { ...org, telephone: null, contactPoint: { contactType: 'Careers', telephone: phone } },
  ]) assert.deepEqual(main(ld(entry)), [])
  assert.deepEqual(main('<b>Mobile</b> ' + link + ld(org)), [])
})

test('a company inbox requires its own intact public citation, even if the mailbox domain matches', () => {
  const fact = { kind: 'email', value: 'info@' + host, url }
  for (const source of ['https://app.' + host + '/contact', origin + '/customers/client', origin + '/contact?token=test',
    'https://other.example@' + host + '/contact', url + '/' + 'x'.repeat(501)]) {
    assert.equal(companyRouteRow([{ ...fact, url: source }], host, 1, '2026-12-17'), null)
    assert.equal(companyRouteRow([{ ...fact, url: source }, fact], host, 1, '2026-12-17')?.source_url, url)
  }
})

test('stored office phone evidence reaches the panel and table without unlocking drafts or hiding the lead', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'London' })
  db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Owner'], where: ['London'] }), job)
  const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
  db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Forest Care','discover','Accepting new clients',?,?,90,80)")
    .run(job, origin + '/news', prose)
  const get: Get = async raw => {
    const u = new URL(raw)
    const pages: Record<string, string> = {
      '/robots.txt': 'User-agent: *\nAllow: /',
      '/news': '<p>' + prose + '</p>',
      '/': '<p>' + prose + '</p>' + link + '<a href="/contact">Contact</a>',
      '/contact': '<p>' + prose + '</p>' + ld(org),
    }
    const body = u.origin === origin ? pages[u.pathname] : undefined
    return { status: body ? 200 : 404, body: body ?? '', finalUrl: raw }
  }
  await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true })
  const lead = db.prepare("SELECT * FROM leads WHERE id='lead'").get() as Parameters<typeof leadCardSummary>[0]
  const rows = visibleLeadChannels(db, 'owner', enrichmentsForLeads(db, 'owner', ['lead'])).lead
  const saved = { ...lead, enrichments: rows }
  assert.deepEqual(displayedCompanyPhones(saved).map(p => [p.number, p.source]), [[phone, url]])
  assert.equal(leadCardSummary(saved).mainLineOnly, true)
  assert.equal(leadCardSummary(saved).approve.ok, false)
  assert.equal(leadCardSummary(saved).contactNoPerson, null)
  assert.equal(leadCardSummary({ ...saved, company_domain: 'unrelated.example' }).mainLineOnly, undefined)
  assert.equal(leadCardSummary({ ...saved, quarantined_at: 1 }).mainLineOnly, undefined)
  assert.deepEqual(enrichmentsForLeads(db, 'other', ['lead']), {})
  assert.equal(db.prepare('SELECT count(*) FROM leads WHERE scan_job_id=?').pluck().get(job), 1)
})
