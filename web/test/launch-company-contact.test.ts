import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { companyRouteRow, crawlJob, extractContacts, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads, type Enrichment } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { visibleLeadChannels } from '../lib/outreach/company-phone-visibility.ts'
import { displayedCompanyPhones } from '../lib/scan/displayed-company-phones.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { createJob } from '../lib/scan/store.ts'
import { createQueryJob } from '../lib/scan/store-db.ts'
import { bindPendingScan, handBackScanStep } from '../lib/scan/lifecycle-sql.ts'
import { pgDb } from '../lib/db/client.ts'
import { bothEngines } from './helpers/engines.ts'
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

test('another branch’s icon and copied call label cannot identify its number as the main office', () => {
  const branches = '<h3>First location</h3><a href="tel:+14165550113" aria-label="Black silhouette of a phone"></a>' +
    '<a href="tel:+14165550113" aria-label="Call +1 416 555 0123">+1 416 555 0113</a>' +
    '<h3>Second location</h3><a href="tel:+14165550114" aria-label="Image of a phone"></a>'
  assert.deepEqual(main(branches + '<p>Call us ' + link + '</p>').map(r => r.value), [phone])
  const ambiguous = '<h3>First location</h3><p>Phone: +1 416 555 0113</p><h3>Second location</h3><p>Phone: +1 416 555 0114</p>'
  assert.deepEqual(main(ambiguous), [])
  assert.deepEqual(main(ambiguous + ld(org)).map(r => r.value), [phone])
  assert.deepEqual(main(ld([org, { ...org, telephone: '+1 416 555 0113' }])), [])
})

test('a conflicting fax or mobile label vetoes every spelling and order of the same number', () => {
  const site = 'forestcare.example.ca'
  const home = 'https://' + site + '/'
  const good = '<p>Main line <a href="tel:+14165550123">Call</a></p>'
  const schema = ld({ ...org, url: home })
  const help = '<p>In an emergency, call our office <a href="tel:4165550123">Call</a></p>'
  const tagged = '<span class="' + 'x'.repeat(100) + '" data-text="true"><a href="tel:4165550123">Call</a></span>'
  const main = (html: string) => extractContacts(html, home, site).filter(r => r.label === 'Company main line')
  assert.deepEqual(main(help), [])
  assert.equal(main(tagged + help + schema).length, 1)
  assert.deepEqual(main(good + '<p>Emergency only <a href="tel:4165550123">Call</a></p>'), [])
  for (const label of ['Fax', 'Mobile']) {
    const bad = '<p>' + label + ' <a href="tel:4165550123">Call</a></p>'
    for (const body of [good + bad, bad + good, good + bad + good, good + '<p>' + label + ': (416) 555-0123</p>']) {
      assert.deepEqual(extractContacts(body + schema, home, site).filter(r => r.label === 'Company main line'), [], body)
    }
  }
})

// Non-breaking hyphens are typography, including when a fax label vetoes
// another occurrence of the same number shown as a main office line.
test('#1640 #2251 a published office number keeps its digits with non-breaking hyphens', () => {
  for (const dash of ['\u2011', '&#8209;', '&#x2011;']) {
    const printed = ['416', '555', '0123'].join(dash)
    assert.deepEqual(main('<p>Phone: ' + printed + '</p>').map(r => r.value), ['416-555-0123'])
    assert.deepEqual(main('<a href="tel:' + printed + '">Call us</a>').map(r => r.value), ['416-555-0123'])
    assert.deepEqual(main('<a href="tel:' + printed + '" aria-label="Call ' + printed + '"></a>').map(r => r.value), ['416-555-0123'])
    assert.deepEqual(main('<p>Phone: 416-555-0123</p><p>Fax: ' + printed + '</p>'), [])
    assert.deepEqual(main('<a href="tel:' + printed + '" aria-label="Call 416' + dash + '555' + dash + '0111"></a>'), [])
    assert.deepEqual(main('<p>Reference: ' + printed + '</p>'), [])
  }
})

test('the company homepage keeps one canonical main line across schema, links and printed formats', () => {
  const site = 'forestcare.example.ca'
  const home = 'https://www.' + site + '/site/home'
  const page = ld({ ...org, url: 'https://' + site + '/' }) +
    '<a href="tel:4165550123">(416) 555-0123</a><p>Phone: (416) 555-0123</p><p>Fax: 416-555-0111</p>'
  const rows = (source: string) => extractContacts(page, source, site).filter(r => r.label === 'Company main line')
  assert.equal(rows(home).length, 1)
  assert.equal(rows(home)[0].url, home)
  assert.equal(rows(home)[0].value, '4165550123')
  for (const source of [home + '/someone', home + '?account=other', home.replace('www.', 'app.'), home.replace('home', 'team')])
    assert.deepEqual(rows(source), [])
  const text = '<p>Telephone: 416-555-0123</p>Toll Free: 1-800-555-0124<br>Fax: 416-555-0111'
  assert.deepEqual(main(text).map(r => r.value), ['416-555-0123'])
})

test('saved lines deduplicate national formats and avoid mixing a homepage number with branch listings', () => {
  const site = 'forestcare.example.ca'
  const home = 'https://' + site + '/'
  const identity = { connector: 'sitecrawl', kind: 'domain_check', value: site + '|identity_checked' }
  const row = (value: string, source_url = home) => ({ connector: 'sitecrawl', kind: 'company_phone', value,
    label: 'Company main line', source_date: '2026-12-17', source_url })
  const lines = (source_url: string, ...rows: ReturnType<typeof row>[]) =>
    displayedCompanyPhones({ company_domain: site, source_url, enrichments: [identity, ...rows] })
  const branches = [row('416-555-0113', home + 'contact'), row('416-555-0114', home + 'contact')]
  assert.deepEqual(lines(home + 'contact', ...branches), [])
  assert.deepEqual(lines(home, ...branches, row(phone)).map(r => r.number), [phone])
  assert.deepEqual(lines(home + 'contact', row(phone), branches[0]).map(r => r.number), [branches[0].value])
  assert.deepEqual(lines(home + 'locations/another', row(phone), branches[0]), [])
  assert.equal(lines(home, row(phone), row('(416) 555-0123', home + 'contact')).length, 1)
  assert.equal(lines(home, row('4165550123', home + 'site/home'))[0]?.source, home + 'site/home')
})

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


test('#1640 #2251 a repeated office line keeps the proof on the lead’s own page when another page was read first', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const local = '416-555-0123'
  const proof = '<p>Office phone: ' + local + '</p>'
  const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
  const cited = origin + '/about-us/'
  const read = async (body: string, options: {
    evidence?: string; who?: string[]; home?: string; linkEvidence?: boolean; contact?: string; disallowEvidence?: boolean
  } = {}) => {
    const { evidence = cited, who = [], home = ld(org), linkEvidence = true, contact = proof, disallowEvidence = false } = options
    const about = evidence.toLowerCase() === cited ? evidence : cited
    const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'London' })
    db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who, where: ['London'] }), job)
    db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,'Forest Care','discover','Accepting new clients',?,?,90,80)")
      .run(job, job, evidence, prose)
    const get: Get = async raw => {
      const u = new URL(raw)
      const pages: Record<string, string> = {
        '/robots.txt': 'User-agent: *\n' + (disallowEvidence ? 'Disallow: /about-us/' : 'Allow: /'),
        '/': '<p>' + prose + '</p>' + home + (linkEvidence ? '<a href="/about-us/">About us</a>' : ''),
        '/contact': contact,
        [new URL(about).pathname]: '<p>' + prose + '</p>' + body,
        '/news': '<p>' + prose + '</p>',
      }
      const finalUrl = raw === cited ? about : raw
      const page = u.origin === origin ? pages[new URL(finalUrl).pathname] : undefined
      return { status: page ? 200 : 404, body: page ?? '', finalUrl }
    }
    await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true })
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(job) as Parameters<typeof leadCardSummary>[0]
    const rows = visibleLeadChannels(db, 'owner', enrichmentsForLeads(db, 'owner', [job]))[job]
    return displayedCompanyPhones({ ...lead, enrichments: rows }).map(p => [p.number, p.source])
  }
  // A generic domain cannot establish that a local number is equivalent
  // to an international one. Only the exact checked citation breaks the tie.
  const bare = '<a href="tel:' + local + '">' + local + '</a>'
  const unlinked = { linkEvidence: false }
  assert.deepEqual(await read(proof, { evidence: origin + '/news' }), [])
  assert.deepEqual(await read('<p>Mobile: ' + local + '</p>'), [])
  assert.deepEqual(await read(bare), [])
  assert.deepEqual(await read(proof + '<p>Call 416-555-0134</p>'), [])
  assert.deepEqual(await read(proof, { who: ['Owner'] }), [[local, cited]])
  assert.deepEqual(await read(proof), [[local, cited]])
  assert.deepEqual(await read(bare + ld(org), unlinked), [], 'repeated homepage schema does not prove a line on the evidence page')
  assert.deepEqual(await read(proof, { ...unlinked, disallowEvidence: true }), [], 'robots still governs the cited path')
  assert.deepEqual(await read(proof, { ...unlinked, home: '' }), [[local, url]], 'an already selected line keeps its source')
  assert.deepEqual(await read(proof, unlinked), [[local, cited]], 'an unlinked source resolves otherwise ambiguous lines')
  assert.deepEqual(await read(proof, { ...unlinked, home: '', contact: '' }), [[local, cited]], 'the unlinked source is the only phone record')
  // A noncanonical About redirect cannot replace a checked Contact citation.
  assert.deepEqual(await read(proof, { evidence: cited.replace(host, host.toUpperCase()), home: '' }), [[local, url]])
})

test('#1640 #2251 an unlinked www office line needs robots rules from that exact origin', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const www = 'https://www.' + host
  const branch = 'https://locations.' + host
  const cited = www + '/about-us/'
  const local = '416-555-0123'
  const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
  const companyPage = '<p>' + prose + '</p>'
  const robotsFile = '/robots.txt'
  const rules = 'User-agent: *\nAllow: /'
  const read = async (robots: string, landing = www) => {
    const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'London' })
    db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ where: ['London'] }), job)
    db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,'Forest Care','discover','Accepting new clients',?,?,90,80)")
      .run(job, job, cited, prose)
    const pages = new Map([
      [origin + robotsFile, { finalUrl: robots, body: rules }],
      [origin + '/', { finalUrl: landing + '/', body: companyPage }],
      [branch + robotsFile, { finalUrl: branch + robotsFile, body: rules }],
      [cited, { finalUrl: cited, body: companyPage + '<p>Office phone: ' + local + '</p>' }],
    ])
    const get: Get = async raw => {
      const page = pages.get(raw)
      return page ? { status: 200, ...page } : { status: 404, finalUrl: raw, body: '' }
    }
    await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true })
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(job) as Parameters<typeof leadCardSummary>[0]
    const rows = visibleLeadChannels(db, 'owner', enrichmentsForLeads(db, 'owner', [job]))[job]
    return displayedCompanyPhones({ ...lead, enrichments: rows }).map(p => [p.number, p.source])
  }
  assert.deepEqual(await read(www + robotsFile), [[local, cited]], 'the canonical www robots and homepage retain the exact www citation')
  assert.deepEqual(await read(origin + robotsFile), [], 'bare robots cannot authorize a www evidence page')
  assert.deepEqual(await read(www + '/crawling-policy'), [], 'a non-robots path cannot authorize a www evidence page')
  assert.deepEqual(await read(www + robotsFile, branch), [], 'the new landing origin’s robots supersedes the earlier www file')
})

test('#1640 #2251 same-domain leads keep distinct unlinked office citations', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'London' })
  db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Owner'], where: ['London'] }), job)
  const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
  const sources = [origin + '/about-us', origin + '/about']
  for (const [i, source] of sources.entries()) {
    db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,'discover','Accepting new clients',?,?,90,80)")
      .run('lead-' + i, job, 'Forest Care', source, prose)
  }
  const get: Get = async raw => {
    const u = new URL(raw)
    const pages: Record<string, string> = {
      '/robots.txt': 'User-agent: *\nAllow: /',
      '/': '<p>' + prose + '</p>' + ld({ ...org, telephone: undefined }),
      '/about-us': '<p>' + prose + '</p><p>Office phone: 416-555-0123</p>',
      '/about': '<p>' + prose + '</p><p>Office phone: 416-555-0123</p>',
    }
    const body = u.origin === origin ? pages[u.pathname] : undefined
    return { status: body ? 200 : 404, body: body ?? '', finalUrl: raw }
  }
  await crawlJob(db, 'owner', job, {
    get, env: {}, gapMs: 0, companyFirstContacts: true, buyerCitedUrls: sources,
  })
  for (const [i, source] of sources.entries()) {
    const id = 'lead-' + i
    const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(id) as Parameters<typeof leadCardSummary>[0]
    const rows = visibleLeadChannels(db, 'owner', enrichmentsForLeads(db, 'owner', [id]))[id]
    assert.deepEqual(displayedCompanyPhones({ ...lead, enrichments: rows }).map(p => [p.number, p.source]),
      [['416-555-0123', source]])
  }
})

test('#1640 #2251 a hinted lead keeps ordinary cache citations for a later publisher lead', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'London' })
  db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Owner'], where: ['London'] }), job)
  const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
  const sources = [origin + '/about-us', 'https://publisher.example/forest-care-story']
  for (const [i, source] of sources.entries()) {
    db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,'discover','Accepting new clients',?,?,90,80)")
      .run('mixed-lead-' + i, job, 'Forest Care', source, prose)
  }
  const get: Get = async raw => {
    if (raw === sources[1]) return { status: 200, body: '<p>' + prose + '</p><a href="' + origin + '/">Forest Care official website</a>', finalUrl: raw }
    const u = new URL(raw)
    const pages: Record<string, string> = {
      '/robots.txt': 'User-agent: *\\nAllow: /',
      '/': '<p>' + prose + '</p>' + ld({ ...org, telephone: undefined }),
      '/about-us': '<p>' + prose + '</p><p>Office phone: 416-555-0123</p>',
      '/about': '<p>' + prose + '</p><p>Office phone: 416-555-0123</p>',
    }
    const body = u.origin === origin ? pages[u.pathname] : undefined
    return { status: body ? 200 : 404, body: body ?? '', finalUrl: raw }
  }
  await crawlJob(db, 'owner', job, {
    get, env: {}, gapMs: 0, companyFirstContacts: true, buyerCitedUrls: [sources[0]],
  })
  const id = 'mixed-lead-1'
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(id) as Parameters<typeof leadCardSummary>[0]
  const rows = visibleLeadChannels(db, 'owner', enrichmentsForLeads(db, 'owner', [id]))[id]
  assert.deepEqual(displayedCompanyPhones({ ...lead, enrichments: rows }).map(p => [p.number, p.source]),
    [['416-555-0123', origin + '/about']])
})

test('#1640 #2251 a timed-out optional replay keeps checked hint observations on the completed ordinary result', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const timedHost = 'forestcare.example'
  const timedOrigin = 'https://' + timedHost
  const publisher = 'https://publisher.example/deadline-forest-care'
  const hint = timedOrigin + '/about-us'
  const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'London' })
  db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Owner'], where: ['London'] }), job)
  const prose = 'Forest Care provides essential services in London. Our practice welcomes new clients and provides our community with advice and support at every step.'
  const sources = [publisher, hint]
  for (const [i, source] of sources.entries()) {
    db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,'discover','Accepting new clients',?,?,90,80)")
      .run('deadline-lead-' + i, job, 'Forest Care', source, prose)
  }
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  t.after(() => { Date.now = realNow })
  const reads: { url: string; exact: boolean }[] = []
  const get: Get = async (raw, opts) => {
    const exact = !!opts?.noRedirect
    reads.push({ url: raw, exact })
    if (raw === publisher) return { status: 200, body: '<p>' + prose + '</p><a href="' + timedOrigin + '/">Forest Care official website</a>', finalUrl: raw }
    const u = new URL(raw)
    if (raw === hint) {
      if (exact) clock += 2000
      return { status: 200, body: '<p>' + prose + '</p><p>Office phone: +1 416 555 0123</p>', finalUrl: raw }
    }
    // A small site has only its home page. Each 200 page spends the host's
    // five-page cap, and the ordinary crawl must leave a slot free for the
    // cited about page's replay, so every other path answers 404.
    if (u.pathname !== '/' && u.pathname !== '/robots.txt') return { status: 404, body: '', finalUrl: raw }
    const body = u.pathname === '/robots.txt' ? 'User-agent: *\\nAllow: /' :
      u.pathname === '/' ? '<p>' + prose + '</p>' + ld({ ...org, url: timedOrigin + '/', telephone: '+1 416 555 0123' }) :
      '<p>' + prose + '</p>'
    return { status: 200, body, finalUrl: raw }
  }
  await crawlJob(db, 'owner', job, {
    get, env: { SITECRAWL_CRAWL_BUDGET_MS: '1000' }, gapMs: 0,
    companyFirstContacts: true, buyerCitedUrls: [hint],
    // The ordinary publisher lead must establish the shared completed crawl;
    // the own-site lead then exercises the bounded authorized replay.
    leads: [
      { id: 'deadline-lead-0', company: 'Forest Care', source_url: publisher },
      { id: 'deadline-lead-1', company: 'Forest Care', source_url: hint },
    ],
  })
  assert.equal(reads.filter(read => read.url === hint && read.exact).length, 1,
    'the second lead exercises one exact authorized hinted replay')
  const rows = visibleLeadChannels(db, 'owner',
    enrichmentsForLeads(db, 'owner', ['deadline-lead-1']))['deadline-lead-1']
  const phones = rows.filter(row => row.kind === 'company_phone')
  assert.ok(phones.some(row => row.value.replace(/\D/g, '').endsWith('4165550123') && row.source_url === hint),
    'the checked hint survives on the per-lead completed result with its exact citation')
})

bothEngines('#2259: the first checked business gets its sourced switchboard and inbox while the scan is running', async ({ db, url: pgUrl, schema }) => {
  const previous = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '1'
  const reader = pgUrl ? pgDb({ connectionString: pgUrl, searchPath: schema }) : db
  try {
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
    const at = Math.floor(Date.now() / 1000)
    const start = async () => {
      const id = await createQueryJob(db, 'owner', { query: 'Clinics in London', offer: 'Business software' }, at)
      const job = await bindPendingScan<Job>(db, id, 'owner', { live: true, build: null }, at)
      assert.ok(job)
      return job
    }
    const leadId = async (job: Job) => {
      const row = await reader.get<{ id: string }>('SELECT id FROM leads WHERE scan_job_id = ?', [job.id])
      assert.ok(row)
      return row.id
    }
    const enrichments = (tenantId: string, id: string) => reader.all<Enrichment>(`SELECT connector, kind, value, label, confidence, source_url, source_date, retrieved_at
      FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ?`, [tenantId, id])
    const job = await start()
    const checks = discoveryWebsiteChecks(db, job, { crawlGet, gapMs: 0 })
    try {
      await checks.publish({ ...lead, contact_research: undefined })
      assert.deepEqual(reads, [], 'no website pass for a provisional result')
      await checks.publish(lead)
      const id = await leadId(job)
      await checks.drain()
      assert.ok(checks.completed(id, host))
      await checks.publish(lead)
      assert.equal(reads.filter(u => u === url).length, 1)
      assert.equal(checks.completed(id, 'unrelated.example'), false)
      assert.deepEqual(await reader.get('SELECT status FROM scan_jobs WHERE id = ?', [job.id]), { status: 'running' })
      const saved = { company_domain: host, source_kind: 'discover', enrichments: await enrichments('owner', id) }
      assert.deepEqual(displayedCompanyPhones(saved).map(p => [p.number, p.source]), [[phone, url]])
      assert.equal(discoverContact(saved)?.email?.address, inbox)
      assert.deepEqual(saved.enrichments.filter(e => e.connector === 'discover' && e.kind === 'email').map(e => e.source_url), [url])
      assert.deepEqual(await enrichments('other', id), [])
      await withdrawDiscoveryLead(db, job, lead)
      assert.equal(await reader.get('SELECT 1 FROM leads WHERE id = ?', [id]), undefined, 'a shared inbox cannot keep a rejected company')
      assert.deepEqual(await enrichments('owner', id), [])
    } finally { await checks.close() }

    const retry = await start()
    const stale = discoveryWebsiteChecks(db, retry, { gapMs: 0, crawlGet: async raw => {
      if (raw === url) {
        await reader.tx(t => handBackScanStep(t, retry, 3, false, at + 1))
        await bindPendingScan(reader, retry.id, 'owner', { live: true, build: null }, at + 1)
      }
      return crawlGet(raw)
    } })
    try {
      await stale.publish(lead)
      await stale.drain()
      assert.deepEqual(await reader.get('SELECT attempts FROM scan_jobs WHERE id = ?', [retry.id]), { attempts: 2 })
      const id = await leadId(retry)
      assert.equal(stale.completed(id, host), false)
      assert.equal((await enrichments('owner', id)).some(e => ['company_route', 'company_phone', 'email'].includes(e.kind)), false)
    } finally { await stale.close() }

    // With one worker, the second website arrives while the first is busy.
    // It must still be read once during discovery, unless the lead is withdrawn.
    const otherSite = 'valleycare.example'
    const other = {
      ...lead, company: 'Valley Care', domain: otherSite, evidence_url: 'https://' + otherSite + '/news',
      signal: prose.replace('Forest', 'Valley'), evidence_quote: prose.replace('Forest', 'Valley'),
    }
    for (const removed of [false, true]) {
      const nextJob = await start()
      const touched = new Set<string>()
      let running = 0, high = 0
      const firstRead = Promise.withResolvers<void>()
      const queue = discoveryWebsiteChecks(db, nextJob, { gapMs: 0, crawlGet: async raw => {
        const site = new URL(raw).hostname
        touched.add(site)
        high = Math.max(high, ++running)
        try {
          if (site === host) await firstRead.promise
          const response = await crawlGet(raw)
          return response && { ...response, body: response.body.replaceAll(host, site)
            .replaceAll('Forest Care', site === host ? 'Forest Care' : 'Valley Care') }
        } finally { running-- }
      } })
      try {
        await queue.publish(lead)
        await queue.publish(other)
        if (removed) await withdrawDiscoveryLead(db, nextJob, other)
        firstRead.resolve()
        await queue.drain()
        assert.equal(high, 1)
        assert.ok(touched.has(host))
        assert.equal(touched.has(otherSite), !removed)
      } finally { firstRead.resolve(); await queue.close() }
    }
  } finally {
    if (previous === undefined) delete process.env.SITECRAWL_ENABLED
    else process.env.SITECRAWL_ENABLED = previous
    if (reader !== db) await reader.close()
  }
})
