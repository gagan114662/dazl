import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { companyRouteRow, crawlJob, extractContacts, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { visibleLeadChannels } from '../lib/outreach/company-phone-visibility.ts'
import { displayedCompanyPhones } from '../lib/scan/displayed-company-phones.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { createJob, createQueryJob } from '../lib/scan/store.ts'
import { type Job, discoveryWebsiteChecks, withdrawDiscoveryLead } from '../lib/scan/runner.ts'
import { discoverContact } from '../lib/discover/card.ts'
import type { CheckedLead } from '../lib/discover/check.ts'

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
  for (const label of ['Main line', 'Reception', 'Front desk', 'Switchboard', 'Phone number', 'Call now']) {
    assert.deepEqual(main('<p>' + label + ': ' + phone + '</p>').map(r => r.value), [phone])
    assert.deepEqual(main('<p>Emergency ' + label + ': ' + phone + '</p>'), [])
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


test('the first checked business gets its printed switchboard and inbox before other companies finish', async t => {
  const previous = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '1'
  t.after(() => { if (previous === undefined) delete process.env.SITECRAWL_ENABLED; else process.env.SITECRAWL_ENABLED = previous })
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
  const lead: CheckedLead = {
    company: 'Forest Care', domain: host, person: null, title: null, confidence: 'high',
    email: null, email_source_url: null, linkedin_url: null, person_source_url: null,
    signal: prose, signal_date: null, why: prose, evidence_url: origin + '/news',
    evidence_quote: prose, proof: 'confirmed', proof_read_by: 'dazl', signal_seen: true, quote_on_page: true,
    claim_lacks: [], page_age: null, date: null, date_source: null, date_on_page: false,
    contact_research: { reason: 'no_match', pages_read: 2, team_pages_read: 0, linkedin_match: false },
  }
  const inbox = 'hello@' + host
  const reads: string[] = []
  const crawlGet: Get = async raw => {
    reads.push(raw)
    const u = new URL(raw)
    const page = u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' :
      u.pathname === '/contact' ? '<p>' + prose + '</p>' + ld(org) + '<p>' + inbox + '</p>' :
      '<p>' + prose + '</p><a href="/contact">Contact</a>'
    return { status: 200, body: page, finalUrl: raw }
  }
  const start = () => {
    const id = createQueryJob(db, 'owner', { query: 'Clinics in London', seller: 'Business software' })
    return db.prepare("UPDATE scan_jobs SET status='running', attempts=1 WHERE id=? RETURNING *").get(id) as Job
  }
  const job = start()
  const checks = discoveryWebsiteChecks(db, job, { crawlGet, gapMs: 0 })
  try {
    checks.publish({ ...lead, contact_research: undefined })
    assert.deepEqual(reads, [], 'no website pass for a provisional result')
    checks.publish(lead)
    const id = db.prepare('SELECT id FROM leads WHERE scan_job_id=?').pluck().get(job.id) as string
    await checks.drain()
    assert.ok(checks.completed(id, host))
    checks.publish(lead)
    assert.equal(reads.filter(u => u === url).length, 1)
    assert.equal(checks.completed(id, 'unrelated.example'), false)
    assert.equal(db.prepare('SELECT status FROM scan_jobs WHERE id=?').pluck().get(job.id), 'running')
    const saved = { company_domain: host, source_kind: 'discover', enrichments: enrichmentsForLeads(db, 'owner', [id])[id] }
    assert.deepEqual(displayedCompanyPhones(saved).map(p => [p.number, p.source]), [[phone, url]])
    assert.equal(discoverContact(saved)?.email?.address, inbox)
    assert.deepEqual(enrichmentsForLeads(db, 'other', [id]), {})
    withdrawDiscoveryLead(db, job, lead)
    assert.equal(db.prepare('SELECT 1 FROM leads WHERE id=?').get(id), undefined, 'a shared inbox cannot keep a rejected company')
    assert.deepEqual(enrichmentsForLeads(db, 'owner', [id]), {})
  } finally { await checks.close() }

  // A lease can change while the website is answering. A stale worker cannot
  // publish either contact against the newer attempt.
  const retry = start()
  const stale = discoveryWebsiteChecks(db, retry, { gapMs: 0, crawlGet: async raw => {
    if (raw === url) db.prepare('UPDATE scan_jobs SET attempts = attempts + 1 WHERE id=?').run(retry.id)
    return crawlGet(raw)
  } })
  try {
    stale.publish(lead)
    await stale.drain()
    assert.ok(db.prepare('SELECT 1 FROM scan_jobs WHERE id=? AND attempts>?').get(retry.id, retry.attempts))
    const id = db.prepare('SELECT id FROM leads WHERE scan_job_id=?').pluck().get(retry.id) as string
    assert.equal(stale.completed(id, host), false)
    assert.equal(enrichmentsForLeads(db, 'owner', [id])[id].some(e => ['company_route', 'company_phone', 'email'].includes(e.kind)), false)
  } finally { await stale.close() }

  // With one worker, the second website arrives while the first is busy.
  // It must still be read once during discovery, unless the lead is withdrawn.
  const otherSite = 'valleycare.example'
  const other = {
    ...lead, company: 'Valley Care', domain: otherSite, evidence_url: 'https://' + otherSite + '/news',
    signal: prose.replace('Forest', 'Valley'), evidence_quote: prose.replace('Forest', 'Valley'),
  }
  for (const removed of [false, true]) {
    const nextJob = start()
    const touched = new Set<string>()
    let running = 0, high = 0
    const queue = discoveryWebsiteChecks(db, nextJob, { gapMs: 0, crawlGet: async raw => {
      const site = new URL(raw).hostname
      touched.add(site)
      high = Math.max(high, ++running)
      try {
        const response = await crawlGet(raw)
        return response && { ...response, body: response.body.replaceAll(host, site)
          .replaceAll('Forest Care', site === host ? 'Forest Care' : 'Valley Care') }
      } finally { running-- }
    } })
    try {
      queue.publish(lead)
      queue.publish(other)
      if (removed) withdrawDiscoveryLead(db, nextJob, other)
      await queue.drain()
      assert.equal(high, 1)
      assert.ok(touched.has(host))
      assert.equal(touched.has(otherSite), !removed)
    } finally { await queue.close() }
  }
})
