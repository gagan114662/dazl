// Refs #2251. Owner ruling: an address a company page prints in two or more named staff sections and in its own footer is the
// company's shared mailbox, not one person's email. The verifier refuses it as a person's email on any page of the company's own
// site, so the website read keeps it as the company contact from that page whatever its path (/meet-the-team, /our-practice/providers),
// not only from contact, about or team paths; otherwise the lead loses the address from both. Made-up pages only.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { companyRouteRow, crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { addEnrichment, enrichmentsForLeads } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { COMPANY_INBOX_LABEL, discoverContact } from '../lib/discover/card.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { verifyContact } from '../lib/discover/enrich.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { type Job, carryCrawledContact, discoveryWebsiteChecks } from '../lib/scan/runner.ts'
import { createJob, createQueryJob } from '../lib/scan/store.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const domain = 'harbor-works.example', origin = `https://${domain}`
const shared = `alexellis@${domain}`
const quote = 'Harbor Works opened a second workshop in Lakeside this year and is hiring for it.'
const mail = (address: string) => `<a href="mailto:${address}">${address}</a>`
const staff = (name: string, role: string) => `<article><h3>${name}</h3><p>${role}</p>${mail(shared)}</article>`
const footer = `<footer><p>Harbor Works</p>${mail(shared)}</footer>`
const intro = 'Harbor Works builds and repairs small boats in Lakeside. Our people answer every customer and help at each step of a repair.'
const sharedPage = `<title>Harbor Works team</title><p>${intro}</p>${staff('Alex Ellis', 'Director')}${staff('Casey Ward', 'Manager')}${footer}`
// Staff pages the read opens from the homepage's own link, on paths the contact, about and team page rule does not cover.
const staffPaths = ['/meet-the-team', '/our-practice/providers']
const site = (path: string, reads: string[] = []): Get => async raw => {
  reads.push(raw)
  const u = new URL(raw)
  const body = u.origin !== origin ? '' : u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' : u.pathname === path ? sharedPage
    : u.pathname === '/' || u.pathname === '/news' ? `<title>Harbor Works</title><p>${quote}</p><a href="${path}">Meet the team</a>${footer}` : ''
  return { status: body ? 200 : 404, body, finalUrl: raw }
}
const discoverEmails = (rows: { connector: string; kind: string; value: string; label: string | null; source_url: string | null }[]) =>
  rows.filter(row => row.connector === 'discover' && row.kind === 'email').map(row => [row.value, row.label, row.source_url])

test('owner ruling: a shared mailbox on a staff page outside the contact paths is the company inbox after research recovery', async t => {
  const previous = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '1'
  t.after(() => { if (previous === undefined) delete process.env.SITECRAWL_ENABLED; else process.env.SITECRAWL_ENABLED = previous })
  for (const path of staffPaths) {
    const team = origin + path
    const page = seenPage(team, { ...htmlToText(sharedPage, true), retrievedAt: 1 })
    const lead = { company: 'Harbor Works', domain, person: null } as never
    const verified = verifyContact(lead, { domain, person: 'Alex Ellis', title: 'Director', person_source_url: team, email: shared,
      email_source_url: team, linkedin_url: null }, new Map([[team, page]]))
    assert.equal(verified.person, 'Alex Ellis', `${path}: the person on the staff page is still verified`)
    assert.equal(verified.email, null, `${path}: the verifier refuses the shared mailbox as the person’s email`)

    const db = new Database(':memory:')
    t.after(() => db.close())
    migrateAllSqlite(db)
    // The research turn names the person and the mailbox but its own proof sentence is not on the page, so the company keeps the
    // proof it was shown with and gains only the contact the checks verified (buyer-research-agent's early-proof recovery).
    const seed: CheckedLead = { company: 'Harbor Works', domain, person: null, title: null, person_source_url: null, linkedin_url: null, email: null,
      email_source_url: null, signal: quote, signal_date: null, why: quote, evidence_url: team, evidence_quote: quote, proof: 'listed',
      proof_read_by: null, signal_seen: true, quote_on_page: true, claim_lacks: [], date_on_page: false, page_age: null, date: null,
      date_source: null, confidence: 'medium' }
    const record = { company: 'Harbor Works', domain, person: 'Alex Ellis', title: 'Director', person_source_url: team, email: shared,
      email_source_url: team, evidence_url: team, evidence_quote: 'A sentence the page does not print.', signal: 'A sentence the page does not print.',
      why: quote, competitive_relation: 'end_buyer', status: 'complete' }
    const researched = await researchBuyer(seed, { location: 'Lakeside', offer: 'Workshop supplies', roles: ['Director'] }, {
      shownEarly: { ...seed, proof: 'confirmed', proof_read_by: 'dazl' },
      search: async () => [], read: async url => url === team ? page : null, mx: async () => true, publish: () => {},
      ask: async () => ({ action: 'finish', record }),
    })
    assert.equal(researched.person, 'Alex Ellis', path)
    assert.equal(researched.email, null, `${path}: recovery does not carry the shared mailbox as the person’s email`)

    const reads: string[] = []
    const id = createQueryJob(db, 'owner', { query: 'Workshops in Lakeside', seller: 'Workshop supplies' })
    db.prepare("UPDATE scan_jobs SET status='running', attempts=1, icp=? WHERE id=?").run(JSON.stringify({ who: ['Director'], where: ['Lakeside'] }), id)
    const job = db.prepare('SELECT * FROM scan_jobs WHERE id=?').get(id) as Job
    const checks = discoveryWebsiteChecks(db, job, { crawlGet: site(path, reads), gapMs: 0 })
    try {
      checks.publish(researched)
      await checks.drain()
    } finally { await checks.close() }
    assert.ok(reads.includes(team), `${path}: the website read opened the staff page`)
    const leadId = db.prepare('SELECT id FROM leads WHERE scan_job_id=?').pluck().get(job.id) as string
    const rows = enrichmentsForLeads(db, 'owner', [leadId])[leadId] ?? []
    assert.deepEqual(discoverEmails(rows), [[shared, COMPANY_INBOX_LABEL, team]], `${path}: the only email row is the company inbox, with the page that prints it`)
    const saved = discoverContact({ source_kind: 'discover', name: 'Alex Ellis', company_domain: domain, enrichments: rows })
    assert.equal(saved?.person?.name, 'Alex Ellis', path)
    assert.equal(saved?.email?.address, shared, path)
    assert.equal(saved?.companyInbox, true, path)
  }
})

test('owner ruling: reading the website again for a saved lead keeps a shared mailbox from a staff page outside the contact paths', async t => {
  for (const path of staffPaths) {
    const team = origin + path
    const db = new Database(':memory:')
    t.after(() => db.close())
    migrateAllSqlite(db)
    const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'Lakeside' })
    db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Director'], where: ['Lakeside'] }), job)
    db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,source_kind,name,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Harbor Works',?,'discover','Alex Ellis',?,?,?,90,80)")
      .run(job, domain, quote, `${origin}/news`, quote)
    addEnrichment(db, 'owner', 'lead', { connector: 'discover', kind: 'person', value: 'Alex Ellis, Director', label: null, confidence: null,
      source_url: team, source_date: '2026-12-01', retrieved_at: 1 })
    await crawlJob(db, 'owner', job, { get: site(path), env: {}, gapMs: 0, companyFirstContacts: true })
    carryCrawledContact(db, 'owner', 'lead', 'Alex Ellis', () => false)
    const rows = enrichmentsForLeads(db, 'owner', ['lead']).lead ?? []
    const read = rows.filter(row => row.connector === 'sitecrawl')
    assert.deepEqual(read.filter(row => row.kind === 'email').map(row => row.value), [], `${path}: the read does not store the shared mailbox as the buyer’s own address`)
    assert.deepEqual(read.filter(row => row.kind === 'company_route').map(row => [row.value, row.source_url]), [[shared, team]], path)
    assert.deepEqual(discoverEmails(rows), [[shared, COMPANY_INBOX_LABEL, team]], path)
    const card = discoverContact({ source_kind: 'discover', name: 'Alex Ellis', company_domain: domain, enrichments: rows })
    assert.equal(card?.person?.name, 'Alex Ellis', path)
    assert.equal(card?.email?.address, shared, path)
    assert.equal(card?.companyInbox, true, path)
  }
})

test('owner ruling: a role mailbox printed once on a staff page outside the contact paths is still not the company route', async t => {
  const office = `office@${domain}`, info = `info@${domain}`
  const cases: [string, Record<string, string>, string[][]][] = [
    // One named person and the footer print it: not shared, so the contact, about and team page rule still decides, and refuses.
    ['a role mailbox beside one person and in the footer', {
      '/': `<title>Harbor Works</title><p>${quote}</p><a href="/meet-the-team">Meet the team</a><footer><p>Harbor Works</p></footer>`,
      '/meet-the-team': `<title>Harbor Works team</title><p>${intro}</p><article><h3>Alex Ellis</h3><p>Director</p>${mail(office)}</article><footer>${mail(office)}</footer>`,
    }, []],
    // The site's own role mailbox on its contact page still comes ahead of a shared staff mailbox.
    ['a contact page role mailbox and a shared staff page', {
      '/': `<title>Harbor Works</title><p>${quote}</p><a href="/contact">Contact</a><a href="/meet-the-team">Meet the team</a>${footer}`,
      '/contact': `<title>Contact Harbor Works</title><p>Write to us at ${mail(info)}.</p>`,
      '/meet-the-team': sharedPage,
    }, [[info, `${origin}/contact`]]],
  ]
  for (const [what, pages, expected] of cases) {
    const db = new Database(':memory:')
    t.after(() => db.close())
    migrateAllSqlite(db)
    const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'Lakeside' })
    db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Director'], where: ['Lakeside'] }), job)
    db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,source_kind,name,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Harbor Works',?,'discover','Alex Ellis',?,?,?,90,80)")
      .run(job, domain, quote, `${origin}/news`, quote)
    const reads: string[] = []
    const get: Get = async raw => {
      reads.push(raw)
      const u = new URL(raw)
      const body = u.origin !== origin ? '' : u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' : pages[u.pathname === '/news' ? '/' : u.pathname] ?? ''
      return { status: body ? 200 : 404, body, finalUrl: raw }
    }
    await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true })
    carryCrawledContact(db, 'owner', 'lead', 'Alex Ellis', () => false)
    assert.ok(reads.includes(`${origin}/meet-the-team`), `${what}: the website read opened the staff page`)
    const rows = enrichmentsForLeads(db, 'owner', ['lead']).lead ?? []
    assert.deepEqual(rows.filter(row => row.kind === 'company_route').map(row => [row.value, row.source_url]), expected, what)
    assert.deepEqual(discoverEmails(rows), expected.map(([value, url]) => [value, COMPANY_INBOX_LABEL, url]), what)
  }
})

test('owner ruling: only a shared mailbox is kept from any page of the site, and only from the site itself', () => {
  const route = (row: { value: string; url: string; shared?: boolean }) => companyRouteRow([{ kind: 'email', ...row }], domain, 1, '2026-12-23')?.source_url ?? null
  const team = `${origin}/meet-the-team`
  assert.equal(route({ value: shared, url: team, shared: true }), team, 'a shared mailbox from a staff page on any path')
  // Any path of the site's own host, a client story included: the address is at the company's own domain and the page's own staff
  // sections and footer print it.
  assert.equal(route({ value: shared, url: `${origin}/customers/client`, shared: true }), `${origin}/customers/client`, 'a shared mailbox on any path of the site')
  assert.equal(route({ value: `office@${domain}`, url: team }), null, 'a role mailbox printed on that page alone still needs a contact, about or team page')
  assert.equal(route({ value: `office@${domain}`, url: `${origin}/contact` }), `${origin}/contact`, 'a role mailbox on the contact page is kept as before')
  for (const [what, url, value] of [
    ['another site', 'https://elsewhere.example/meet-the-team', shared],
    ['a subdomain page', `https://app.${domain}/meet-the-team`, shared],
    ['a page served over http', `http://${domain}/meet-the-team`, shared],
    ['a page with a query', `${team}?page=2`, shared],
    ['a page with a fragment', `${team}#staff`, shared],
    ['a page with a port', `https://${domain}:8443/meet-the-team`, shared],
    ['a page with a sign-in', `https://user:secret@${domain}/meet-the-team`, shared],
    ['an address at another domain', team, 'alexellis@elsewhere.example'],
  ]) assert.equal(route({ value, url, shared: true }), null, what)
})
