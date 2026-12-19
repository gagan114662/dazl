import { test } from 'node:test'
import assert from 'node:assert/strict'
import { companyRouteRow, contactPageOnSite, extractContacts } from '../lib/connectors/sitecrawl.ts'
import { companyLines } from '../lib/discover/company-lines.ts'
const host = 'agency.example'
const url = 'https://agency.example/contact'
const extract = (html: string) => extractContacts(html, url, host)
const phones = (html: string) => extract(html).filter(r => r.kind === 'phone').map(r => r.value)

test('office contact page with international numbers on their own lines and an encoded inbox', () => {
  const rows = extract('<a href="mailto:sales%40agency.example?subject=Demo">Sales</a><p>United States Headquarters</p><p>+1 (512) 555 0101</p><p>United Kingdom</p><p>+44 (0) 20 7946 0102</p>')
  assert.deepEqual(rows.map(r => r.value), ['sales@agency.example', '+1 (512) 555 0101', '+44 (0) 20 7946 0102'])
  assert.ok(rows.every(r => r.url === url))
})

test('company structured telephone is tied to its own URL and never taken from an employee or vendor', () => {
  const html = '<script type="application/ld+json">' + JSON.stringify({ '@graph': [
    { '@type': 'Organization', url, contactPoint: [{ telephone: ['+1 512 555 0100'], email: ['info@agency.example'] }] },
    { '@type': 'Person', url, telephone: '+1 512 555 0101' },
    { '@type': 'Organization', url: 'https://other.example/', telephone: '+1 512 555 0102' },
  ] }) + '</script>'
  assert.deepEqual(phones(html), ['+1 512 555 0100'])
  assert.equal(extract(html).find(r => r.kind === 'email')?.value, 'info@agency.example')
})

test('a tel extension never gets concatenated to the subscriber number', () => {
  assert.deepEqual(phones('<a href="tel:+15125550101;ext=246">Call</a>'), ['+15125550101'])
  assert.deepEqual(phones('<a href="tel:+1 (512) 555-0102">Dial</a>'), ['+1 (512) 555-0102'])
  assert.deepEqual(phones('<p>2026-12-17</p><p>PO: 20261217123</p><a href="tel:invalid123456789">Call</a>'), [])
})

test('both contact types survive the per-page limit', () => {
  const rows = extract('info@agency.example contact@agency.example sales@agency.example hello@agency.example office@agency.example team@agency.example <a href="tel:+15125550101">Call</a>')
  assert.equal(rows.length, 6)
  assert.ok(rows.some(r => r.kind === 'phone'))
  assert.ok(rows.some(r => r.kind === 'email'))
})

test('only published company numbers can appear, with their source, even beside an email', () => {
  const row = { connector: 'sitecrawl', kind: 'company_phone', value: '+1 (512) 555-0100', source_url: url }
  const check = { connector: 'sitecrawl', kind: 'domain_check', value: host + '|identity_checked' }
  const lead = { company_domain: host, enrichments: [check, row, row, { ...row, kind:'email', value:'info@agency.example' }] }
  assert.deepEqual(companyLines(lead), [{ number: row.value, href: 'tel:+15125550100', source: url }])
  assert.deepEqual(companyLines({ enrichments: [check, row] }), [])
  assert.deepEqual(companyLines({ ...lead, enrichments: [row] }), [])
  assert.deepEqual(companyLines({ ...lead, company_domain: 'another.example' }), [])
  for (const source_url of ['https://app.agency.example/contact', 'https://agency.example/customers', 'https://other.example/', 'javascript:void(0)', 'https://other.example@agency.example/']) {
    assert.deepEqual(companyLines({ ...lead, enrichments: [check, { ...row, source_url }] }), [])
  }
  assert.deepEqual(companyLines({ ...lead, quarantined_at: 1 }), [])
  assert.deepEqual(companyLines({ ...lead, enrichments: [check, { ...row, connector: 'apollo' }] }), [])
})

import Database from 'better-sqlite3'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { addEnrichment, enrichmentsForLeads } from '../lib/connectors/store.ts'
import { COMPANY_INBOX_LABEL } from '../lib/discover/card.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createJob } from '../lib/scan/store.ts'

test('company crawl stores both channels and a phone refresh preserves the proven buyer', async () => {
  const db = new Database(':memory:')
  try {
    migrateAllSqlite(db)
    const job = createJob(db, 'tenant', { business_name: 'Seller', industry: 'services', location: 'London' })
    db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who:['Managing Director'], where:['London'] }), job)
    const origin = 'https://cedarworks.co.uk'
    db.prepare('INSERT INTO leads (id,scan_job_id,company,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,?,?,?,90,80)')
      .run('lead', job, 'Cedar Works', 'Hiring', origin + '/event', 'Cedar Works')
    const prose = 'Cedar Works provides design and installation for commercial workshops and offices in London. Our team advises architects and developers on restoration, planning and construction of their new facilities throughout the region.'
    let number = '+44 20 7946 0100'
    const get: Get = async raw => {
      const u = new URL(raw)
      const pages: Record<string, string> = {
        '/robots.txt': 'User-agent: *\nAllow: /',
        '/event': '<p>' + prose + '</p>',
        '/': '<p>' + prose + '</p><a href="/team">Team</a><a href="tel:' + number + '">Call</a>',
        '/team': '<p>' + prose + '</p><article><h2>Emma Green</h2><p>Managing Director</p><a href="mailto:emma.green@cedarworks.co.uk">emma.green@cedarworks.co.uk</a></article>',
      }
      const body = u.origin === origin ? pages[u.pathname] : undefined
      return { status: body ? 200 : 404, body: body ?? '', finalUrl: raw }
    }
    // Simulate a prior discovery pass that had already copied an old shared
    // inbox from this website. This revision no longer publishes that inbox.
    for (const [connector, kind, label] of [['sitecrawl', 'company_route', 'company route'], ['discover', 'email', COMPANY_INBOX_LABEL]]) {
      addEnrichment(db, 'tenant', 'lead', { connector, kind, value: 'hello@cedarworks.co.uk', label,
        source_url: origin + '/', source_date: '2026-12-14', retrieved_at: 1, confidence: null })
    }
    for (const refresh of [false, true]) {
      if (refresh) number = '+44 20 7946 0101'
      await crawlJob(db, 'tenant', job, { get, gapMs: 0, env: {}, companyFirstContacts: true, phoneOnlyIds: new Set(refresh ? ['lead'] : []) })
      const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
      assert.equal(rows.some(r => r.value === 'hello@cedarworks.co.uk'), false, 'a full refresh withdraws the obsolete inbox and its discovery copy')
      assert.deepEqual(rows.filter(r => r.kind === 'email').map(r => r.value), ['emma.green@cedarworks.co.uk'])
      assert.deepEqual(rows.filter(r => r.kind === 'person').map(r => r.value), ['Emma Green, Managing Director'])
      assert.deepEqual(rows.filter(r => r.kind === 'company_phone').map(r => [r.value,r.source_url]), [[number, origin + '/']])
      const current = db.prepare("SELECT company_domain FROM leads WHERE id='lead'").get() as {company_domain: string}
      assert.deepEqual(companyLines({ ...current, enrichments: rows }), [{ number, href: 'tel:' + number.replace(/ /g, ''), source: origin + '/' }])
      assert.deepEqual(enrichmentsForLeads(db, 'other', ['lead']), {})
    }
    // A reviewed identity may change while a phone refresh is in progress.
    const changed: Get = async raw => {
      if (raw === origin + '/') db.prepare("UPDATE leads SET company_domain = 'new.example' WHERE id = 'lead'").run()
      return get(raw)
    }
    await crawlJob(db, 'tenant', job, { get: changed, gapMs: 0, env: {}, companyFirstContacts: true, phoneOnlyIds: new Set(['lead']) })
    assert.equal(db.prepare("SELECT company_domain FROM leads WHERE id='lead'").pluck().get(), 'new.example')
    const saved = enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
    assert.equal(saved.some(r => r.kind === 'company_phone'), false)
    assert.deepEqual(saved.filter(r => r.kind === 'email').map(r => r.value), ['emma.green@cedarworks.co.uk'])
  } finally { db.close() }
})

test('a customer page cannot lend its contact details to the hosting platform', () => {
  assert.equal(contactPageOnSite('https://app.agency.example/client-name', host), false)
  assert.equal(contactPageOnSite('https://agency.example/customers/contact', host), false)
  assert.equal(contactPageOnSite('https://www.agency.example/en/contact/', host), true)
  assert.equal(contactPageOnSite('https://agency.example/our-team/consultant', host), true)
  assert.equal(contactPageOnSite('https://agency.example/press/news', host), false)
})

test('a tag on a restricted mailbox cannot turn it into an outreach address', () => {
  for (const address of ['support+case', 'help+service', 'press+news', 'media+requests']) {
    assert.equal(companyRouteRow(extract(address + '@' + host), host, 1, '2026-12-17'), null)
  }
  assert.equal(companyRouteRow(extract('sales+team@' + host), host, 1, '2026-12-17')?.value, 'sales+team@' + host)
})
