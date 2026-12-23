import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createJob } from '../lib/scan/store.ts'
import { carryCrawledContact } from '../lib/scan/runner.ts'
import { addEnrichment, enrichmentsForLeads } from '../lib/connectors/store.ts'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { COMPANY_INBOX_LABEL, discoverContact, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { verifyContact } from '../lib/discover/enrich.ts'
import type { CheckedLead } from '../lib/discover/check.ts'

const domain = 'harbor-works.example', origin = `https://${domain}`, team = `${origin}/team`, address = `alex@${domain}`
const quote = 'Harbor Works expanded its workshop in Oakville.'
const html = `<title>Harbor Works team</title><p>${quote}</p><article><h3>Alex Ellis, Director</h3><p>${address}</p></article><article><h3>Casey Ward, Manager</h3><p>${address}</p></article><footer>${address}</footer>`
const page = seenPage(team, { ...htmlToText(html, true), retrievedAt: 1 })

test('owner request: recovery retains a shared company address with early proof', async () => {
  const seed: CheckedLead = { company: 'Harbor Works', domain, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, signal: quote, signal_date: null, why: quote, evidence_url: team, evidence_quote: quote, proof: 'listed', proof_read_by: null, signal_seen: true, quote_on_page: true, claim_lacks: [], date_on_page: false, page_age: null, date: null, date_source: null, confidence: 'medium' }
  const record = { company: 'Harbor Works', domain, person: 'Alex Ellis', title: 'Director', person_source_url: team, email: address, email_source_url: team, evidence_url: team, evidence_quote: 'A different sentence not printed on the page.', signal: 'A different sentence not printed on the page.', why: quote, competitive_relation: 'end_buyer', status: 'complete' }
  const result = await researchBuyer(seed, { location: 'Oakville', offer: 'Workshop supplies', roles: ['Director'] }, {
    shownEarly: { ...seed, proof: 'confirmed', signal_seen: true, quote_on_page: true, evidence_quote: quote },
    search: async () => [], read: async url => url === team ? page : null, mx: async () => true, publish: () => {},
    ask: async () => ({ action: 'finish', record }),
  })
  assert.equal(result.email, address)
  assert.equal(result.email_company_inbox, true)
})

test('owner request: refresh preserves a shared address as company contact, not a personal address', async () => {
  const db = new Database(':memory:')
  try {
    migrateAllSqlite(db)
    const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'Oakville' })
    db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Director'], where: ['Oakville'] }), job)
    db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,source_kind,name,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Harbor Works',?,'discover','Alex Ellis',?,?,?,90,80)").run(job, domain, quote, `${origin}/news`, quote)
    const row = (label: string, source_url: string) => ({ connector: 'discover', kind: 'email', value: address, label, confidence: null, source_url, source_date: '2026-12-01', retrieved_at: 1 })
    addEnrichment(db, 'owner', 'lead', row(COMPANY_INBOX_LABEL, team))
    addEnrichment(db, 'owner', 'lead', row(PAGE_PROVEN_EMAIL_LABEL, `${origin}/other`))
    const get: Get = async raw => {
      const u = new URL(raw)
      const pages: Record<string, string> = { '/robots.txt': 'User-agent: *\nAllow: /', '/news': `<p>${quote}</p>`, '/': `<p>${quote}</p><a href="/team">Team</a>`, '/team': html }
      const body = u.origin === origin ? pages[u.pathname] : undefined
      return { status: body ? 200 : 404, body: body ?? '', finalUrl: raw }
    }
    await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true, buyerCitedUrls: [team] })
    carryCrawledContact(db, 'owner', 'lead', 'Alex Ellis', () => false)
    const rows = enrichmentsForLeads(db, 'owner', ['lead']).lead ?? []
    assert.equal(rows.some(row => row.connector === 'discover' && row.value === address && row.label === PAGE_PROVEN_EMAIL_LABEL), false)
    const result = discoverContact({ source_kind: 'discover', name: 'Alex Ellis', company_domain: domain, signal: quote, enrichments: rows } as never)
    assert.equal(result?.email?.address, address)
    assert.equal(result?.companyInbox, true)
  } finally { db.close() }
})

test('owner request: a partners heading explicitly identifying own staff keeps their business address', () => {
  const other = 'alex@partner-service.example'
  const html = `<title>Harbor Works</title><h2>Our Partners — Our Staff</h2><p>Alex Ellis Director ${other}</p>`
  const source = seenPage(team, { ...htmlToText(html, true), retrievedAt: 1 })
  const candidate = { domain, person: 'Alex Ellis', title: 'Director', person_source_url: team, email: other, email_source_url: team, linkedin_url: null }
  const result = verifyContact({ company: 'Harbor Works', domain, person: null } as never, candidate, new Map([[team, source]]))
  assert.equal(result.email, other)
  const external = html.replace('Our Partners — Our Staff', 'Our Partners — Speak with our staff')
  const externalPage = seenPage(team, { ...htmlToText(external, true), retrievedAt: 1 })
  assert.equal(verifyContact({ company: 'Harbor Works', domain, person: null } as never, candidate, new Map([[team, externalPage]])).email, null)
})

test('owner request: an independently published personal address still takes precedence over a different company inbox', () => {
  const personal = `alex.ellis@${domain}`
  const rows = [
    { connector: 'discover', kind: 'email', value: address, label: COMPANY_INBOX_LABEL, source_url: team },
    { connector: 'discover', kind: 'email', value: personal, label: PAGE_PROVEN_EMAIL_LABEL, source_url: team },
  ]
  const result = discoverContact({ source_kind: 'discover', name: 'Alex Ellis', company_domain: domain, enrichments: rows })
  assert.equal(result?.email?.address, personal)
  assert.equal(result?.companyInbox, undefined)
})
