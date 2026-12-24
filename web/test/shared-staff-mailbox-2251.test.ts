// Refs #2251. Owner ruling: an address a company page prints in two or more named staff sections and in its own footer is
// the company's shared mailbox, not one person's email. It reaches the lead only as the company contact the website read
// keeps (company route, shown as the company inbox), through research recovery and saving. Made-up pages only.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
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

const domain = 'harbor-works.example', origin = `https://${domain}`, team = `${origin}/team`
const shared = `alexellis@${domain}`
const quote = 'Harbor Works opened a second workshop in Lakeside this year and is hiring for it.'
const mail = (address: string) => `<a href="mailto:${address}">${address}</a>`
const staff = (name: string, role: string, address = shared) => `<article><h3>${name}</h3><p>${role}</p>${mail(address)}</article>`
const footer = (address = shared) => `<footer><p>Harbor Works</p>${mail(address)}</footer>`
const intro = 'Harbor Works builds and repairs small boats in Lakeside. Our people answer every customer and help at each step of a repair.'
const sharedPage = `<title>Harbor Works team</title><p>${intro}</p>${staff('Alex Ellis', 'Director')}${staff('Casey Ward', 'Manager')}${footer()}`
const page = (html: string) => seenPage(team, { ...htmlToText(html, true), retrievedAt: 1 })
const lead = { company: 'Harbor Works', domain, person: null } as never
const proposed = (person: string, title: string) =>
  ({ domain, person, title, person_source_url: team, email: shared, email_source_url: team, linkedin_url: null })
const site = (reads: string[] = []): Get => async raw => {
  reads.push(raw)
  const u = new URL(raw)
  const body = u.origin !== origin ? '' : u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' : u.pathname === '/team' ? sharedPage
    : u.pathname === '/' || u.pathname === '/news' ? `<title>Harbor Works</title><p>${quote}</p><a href="/team">Our team</a>${footer()}` : ''
  return { status: body ? 200 : 404, body, finalUrl: raw }
}
const discoverEmails = (rows: { connector: string; kind: string; value: string; label: string | null; source_url: string | null }[]) =>
  rows.filter(row => row.connector === 'discover' && row.kind === 'email').map(row => [row.value, row.label, row.source_url])

test('owner ruling: a mailbox printed for two named staff and in the footer is neither person’s email', () => {
  for (const [person, title] of [['Alex Ellis', 'Director'], ['Casey Ward', 'Manager']]) {
    const result = verifyContact(lead, proposed(person, title), new Map([[team, page(sharedPage)]]))
    assert.equal(result.person, person, 'the person on the staff page is still verified')
    assert.equal(result.email, null, `${person} is not given the company's shared mailbox`)
  }
})

test('owner ruling: a staff mailbox the page does not share between people stays that person’s email', () => {
  const pages: [string, string][] = [
    ['one staff section and the footer', staff('Alex Ellis', 'Director') + footer()],
    ['two staff sections and no footer', staff('Alex Ellis', 'Director') + staff('Casey Ward', 'Manager')],
    ['the same person in two sections', staff('Alex Ellis', 'Director') + staff('Alex J. Ellis', 'Director') + footer()],
    ['the same person with and without an honorific', staff('Dr. Alex Ellis', 'Director') + staff('Alex Ellis', 'Director') + footer()],
    ['a footer that prints a different address', staff('Alex Ellis', 'Director') + staff('Casey Ward', 'Manager') + footer(`office@${domain}`)],
    ['a hidden second staff section', staff('Alex Ellis', 'Director') + `<div hidden>${staff('Casey Ward', 'Manager')}</div>` + footer()],
    ['a second section that links a group of recipients', staff('Alex Ellis', 'Director') +
      `<article><h3>Casey Ward</h3><p>Manager</p><a href="mailto:${shared},casey@${domain}">Email us both</a></article>` + footer()],
  ]
  for (const [what, html] of pages) {
    const result = verifyContact(lead, proposed('Alex Ellis', 'Director'), new Map([[team, page(`<title>Harbor Works team</title>${html}`)]]))
    assert.equal(result.email, shared, what)
  }
})

// The same ruling when a site builds its staff cards from div or list items, or nests sections, instead of articles.
const card = (tag: string, name: string, role: string, address = shared) => `<${tag} class="card"><h3>${name}</h3><p>${role}</p>${mail(address)}</${tag}>`
const nested = (address = shared) => `<section><h2>Our people</h2><section><h3>Alex Ellis, Director</h3><p>${mail(address)}</p></section>` +
  `<section><div class="inner"><h3>Casey Ward</h3><p>Manager</p><p>${mail(shared)}</p></div></section></section>`

test('owner ruling: a mailbox shared by two named staff and the footer is neither person’s email in div, list and nested-section layouts', () => {
  const layouts: [string, string][] = [
    ['div cards', `<div class="grid">${card('div', 'Alex Ellis', 'Director')}${card('div', 'Casey Ward', 'Manager')}</div>${footer()}`],
    ['list items', `<ul class="team">${card('li', 'Alex Ellis', 'Director')}${card('li', 'Casey Ward', 'Manager')}</ul>${footer()}`],
    ['nested sections', nested() + footer()],
    ['cards with a lower-rank subheading and the mailbox beside the photo', `<section><h2>Our people</h2>` +
      `<article><div class="body"><h3>Alex Ellis, Director</h3><h4>Member of the Lakeside Guild</h4></div><div class="media">${mail(shared)}</div></article>` +
      `<article><div class="body"><div><h3>Casey Ward, Manager</h3></div><p>${mail(shared)}</p></div></article></section>${footer()}`],
  ]
  for (const [what, html] of layouts) {
    for (const [person, title] of [['Alex Ellis', 'Director'], ['Casey Ward', 'Manager']]) {
      const result = verifyContact(lead, proposed(person, title), new Map([[team, page(`<title>Harbor Works team</title><p>${intro}</p>${html}`)]]))
      assert.equal(result.person, person, `${what}: the person on the staff page is still verified`)
      assert.equal(result.email, null, `${what}: ${person} is not given the company's shared mailbox`)
    }
  }
})

test('owner ruling: in div, list and nested-section layouts a staff mailbox the page does not share stays that person’s email', () => {
  const pages: [string, string][] = [
    ['one div card and the footer', card('div', 'Alex Ellis', 'Director') + footer()],
    ['two list items and no footer', `<ul>${card('li', 'Alex Ellis', 'Director')}${card('li', 'Casey Ward', 'Manager')}</ul>`],
    ['two div cards and a footer that prints a different address', card('div', 'Alex Ellis', 'Director') + card('div', 'Casey Ward', 'Manager') + footer(`office@${domain}`)],
    ['a hidden second div card', card('div', 'Alex Ellis', 'Director') + `<div hidden>${card('div', 'Casey Ward', 'Manager')}</div>` + footer()],
    ['the same person in two list items', `<ul>${card('li', 'Alex Ellis', 'Director')}${card('li', 'Alex J. Ellis', 'Director')}</ul>` + footer()],
    ['a staff card inside the footer', card('div', 'Alex Ellis', 'Director') + `<footer>${card('div', 'Casey Ward', 'Manager')}<p>Harbor Works</p>${mail(shared)}</footer>`],
  ]
  for (const [what, html] of pages) {
    const result = verifyContact(lead, proposed('Alex Ellis', 'Director'), new Map([[team, page(`<title>Harbor Works team</title>${html}`)]]))
    assert.equal(result.email, shared, what)
  }
})

test('owner ruling: after research recovery the website read keeps the shared mailbox as the company contact beside the person', async t => {
  const previous = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '1'
  t.after(() => { if (previous === undefined) delete process.env.SITECRAWL_ENABLED; else process.env.SITECRAWL_ENABLED = previous })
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
    search: async () => [], read: async url => url === team ? page(sharedPage) : null, mx: async () => true, publish: () => {},
    ask: async () => ({ action: 'finish', record }),
  })
  assert.equal(researched.person, 'Alex Ellis')
  assert.equal(researched.email, null, 'recovery does not carry the shared mailbox as the person’s email')

  const reads: string[] = []
  const id = createQueryJob(db, 'owner', { query: 'Workshops in Lakeside', seller: 'Workshop supplies' })
  db.prepare("UPDATE scan_jobs SET status='running', attempts=1, icp=? WHERE id=?").run(JSON.stringify({ who: ['Director'], where: ['Lakeside'] }), id)
  const job = db.prepare('SELECT * FROM scan_jobs WHERE id=?').get(id) as Job
  const checks = discoveryWebsiteChecks(db, job, { crawlGet: site(reads), gapMs: 0 })
  try {
    checks.publish(researched)
    await checks.drain()
  } finally { await checks.close() }
  assert.ok(reads.includes(team), 'the website read opened the staff page')
  const leadId = db.prepare('SELECT id FROM leads WHERE scan_job_id=?').pluck().get(job.id) as string
  const rows = enrichmentsForLeads(db, 'owner', [leadId])[leadId] ?? []
  assert.deepEqual(discoverEmails(rows), [[shared, COMPANY_INBOX_LABEL, team]], 'the only email row is the company inbox, with the page that prints it')
  const saved = discoverContact({ source_kind: 'discover', name: 'Alex Ellis', company_domain: domain, enrichments: rows })
  assert.equal(saved?.person?.name, 'Alex Ellis')
  assert.equal(saved?.email?.address, shared)
  assert.equal(saved?.companyInbox, true)
})

test('owner ruling: reading the website again for a saved lead restores the shared mailbox as its company inbox', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'Lakeside' })
  db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Director'], where: ['Lakeside'] }), job)
  db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,source_kind,name,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Harbor Works',?,'discover','Alex Ellis',?,?,?,90,80)")
    .run(job, domain, quote, `${origin}/news`, quote)
  const saved = { value: shared, confidence: null, source_url: team, source_date: '2026-12-01', retrieved_at: 1 }
  addEnrichment(db, 'owner', 'lead', { ...saved, connector: 'discover', kind: 'person', value: 'Alex Ellis, Director', label: null })
  addEnrichment(db, 'owner', 'lead', { ...saved, connector: 'discover', kind: 'email', label: COMPANY_INBOX_LABEL })
  await crawlJob(db, 'owner', job, { get: site(), env: {}, gapMs: 0, companyFirstContacts: true })
  carryCrawledContact(db, 'owner', 'lead', 'Alex Ellis', () => false)
  const rows = enrichmentsForLeads(db, 'owner', ['lead']).lead ?? []
  const read = rows.filter(row => row.connector === 'sitecrawl')
  assert.deepEqual(read.filter(row => row.kind === 'person').map(row => [row.value, row.source_url]), [['Alex Ellis, Director', team]])
  assert.deepEqual(read.filter(row => row.kind === 'email').map(row => row.value), [], 'the read does not store the shared mailbox as the buyer’s own address')
  assert.deepEqual(read.filter(row => row.kind === 'company_route').map(row => [row.value, row.source_url]), [[shared, team]])
  assert.deepEqual(discoverEmails(rows), [[shared, COMPANY_INBOX_LABEL, team]], 'the read withdrew the old copy and stored it again from the page')
  const card = discoverContact({ source_kind: 'discover', name: 'Alex Ellis', company_domain: domain, enrichments: rows })
  assert.equal(card?.person?.name, 'Alex Ellis')
  assert.equal(card?.companyInbox, true)
})

test('owner ruling: a shared mailbox on a page only another lead’s research cited is not this lead’s company route', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createJob(db, 'owner', { business_name: 'Seller', industry: 'services', location: 'Lakeside' })
  db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ who: ['Director'], where: ['Lakeside'] }), job)
  const story = 'https://publisher.example/harbor-works'
  const add = db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,'Harbor Works','discover',?,?,?,90,?)")
  add.run('cited', job, quote, `${origin}/news`, quote, 90)
  add.run('linked', job, quote, story, quote, 80)
  const read = site()
  const get: Get = async (raw, opts) => raw === story ? { status: 200, body: `<p>${quote}</p><a href="${origin}/">Harbor Works</a>`, finalUrl: raw }
    : new URL(raw).pathname === '/' ? { status: 200, body: `<title>Harbor Works</title><p>${quote}</p>${footer()}`, finalUrl: raw } : read(raw, opts)
  await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true, buyerCitedUrls: [team], concurrency: 1 })
  const routes = (id: string) => (enrichmentsForLeads(db, 'owner', [id])[id] ?? []).filter(row => row.kind === 'company_route').map(row => [row.value, row.source_url])
  assert.deepEqual(routes('cited'), [[shared, team]], 'the lead whose research cited the staff page keeps it')
  assert.deepEqual(routes('linked'), [], 'another lead on the same website does not')
})
