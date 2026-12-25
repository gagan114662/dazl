// Refs #2251. A real agency's website printed only two mailboxes, both in its footer: a general one written as a greeting
// ("Anything else? say.hi@...") and a new-business one ("Want to work with us? Talk to <first name>. growth@..."). The website
// read kept neither, so the lead showed no contact at all. Such mailboxes are the company's shared desks: they are shown as the
// company inbox, never as a person's address, and like every shared inbox they never make the lead Ready (#2606).
// Made-up company, person and domain; the footer follows the real page's wording.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { companyRouteRow, crawlJob, extractContacts, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { COMPANY_INBOX_LABEL, discoverContact, discoverState } from '../lib/discover/card.ts'
import { isGenericInbox } from '../lib/outreach/generic-inbox.ts'
import { personalAddresses } from '../lib/people/email-pattern.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { carryCrawledContact } from '../lib/scan/runner.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { routedDomain } from './helpers/mailbox-evidence.ts'

const domain = 'brightfield-studio.example', origin = `https://${domain}`
const quote = 'Brightfield Studio is an independent brand agency in Lakeside and is hiring an account director.'
const footer = (business = `growth@${domain}`, general = `say.hi@${domain}`) => `<footer><p>Want to work with us? Talk to Robin. ` +
  `<a href="mailto:${business}">${business}</a></p><p>Anything Else? <a href="mailto:${general}">${general}</a> or ` +
  `<a href="tel:+15550100123">555-010-0123</a></p></footer>`
const route = (html: string, page = `${origin}/`) => companyRouteRow(extractContacts(html, page, domain), domain, 1, '2026-12-24')

test('#2251 a general mailbox written as a greeting, or a new-business mailbox, is the company route', () => {
  for (const local of ['say.hi', 'sayhi', 'say-hello', 'sayhello', 'hey', 'howdy', 'hithere', 'hello.there', 'heythere',
    'growth', 'newbusiness', 'new.business', 'new-business', 'newbiz']) {
    const email = `${local}@${domain}`
    const row = route(`<p>Write to us: <a href="mailto:${email}">${email}</a></p>`)
    assert.equal(row?.value, email, local)
    assert.equal(row?.kind, 'company_route', local)
    assert.equal(row?.source_url, `${origin}/`, local)
    assert.ok(isGenericInbox(email), `${local} is a shared desk, never a person`)
    assert.deepEqual(personalAddresses(email, domain), [], `${local} is never read as a person's address format`)
  }
  assert.equal(route(footer())?.value, `growth@${domain}`, 'the real footer shape: the first mailbox it prints')
  assert.equal(route(footer(`careers@${domain}`))?.value, `say.hi@${domain}`, 'a careers desk beside it is still refused')
})

test('#2251 only the whole mailbox counts: a person\'s address or another site\'s mailbox is not the company route', () => {
  for (const local of ['sayid', 'hayes', 'heyward', 'howdy.jane', 'hithere.robin', 'growthorne', 'growth.careers', 'newbusiness.press', 'robin.growth']) {
    assert.equal(route(`<p>${local}@${domain}</p>`), null, local)
    assert.equal(isGenericInbox(`${local}@${domain}`), false, local)
  }
  assert.equal(route(footer(`growth@other.example`, `say.hi@other.example`)), null, 'mailboxes at another business')
  assert.equal(route(footer(), 'https://directory.example/brightfield'), null, 'printed on another site')
})

test('#2251 a site that prints only these two mailboxes shows the company inbox on its lead, not Ready', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createQueryJob(db, 'owner', { query: 'Brand agencies in Lakeside that are hiring', seller: 'Recruiting for agencies' })
  db.prepare("UPDATE scan_jobs SET status='running', attempts=1, icp=? WHERE id=?").run(JSON.stringify({ who: ['Founder'], where: ['Lakeside'] }), job)
  db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Brightfield Studio',?,'discover',?,?,?,90,80)")
    .run(job, domain, quote, `${origin}/news`, quote)
  const page = `<title>Brightfield Studio</title><h1>Brightfield Studio</h1><p>${quote}</p>${footer()}`
  const get: Get = async raw => {
    const u = new URL(raw)
    const body = u.origin !== origin ? '' : u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' : u.pathname === '/' || u.pathname === '/news' ? page : ''
    return { status: body ? 200 : 404, body, finalUrl: raw }
  }
  await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true })
  carryCrawledContact(db, 'owner', 'lead', null, () => false)
  const rows = enrichmentsForLeads(db, 'owner', ['lead']).lead ?? []
  assert.deepEqual(rows.filter(row => row.connector === 'sitecrawl' && row.kind === 'company_route').map(row => [row.value, row.source_url]),
    [[`growth@${domain}`, `${origin}/`]], 'the website read keeps the company route, with the page that prints it')
  assert.deepEqual(rows.filter(row => row.connector === 'discover' && row.kind === 'email').map(row => [row.value, row.label]),
    [[`growth@${domain}`, COMPANY_INBOX_LABEL]], 'the lead carries it as the company inbox, never as a person\'s email')
  const lead = { source_kind: 'discover', name: null, company: 'Brightfield Studio', company_domain: domain, source_url: `${origin}/news`, fit: 4, intent: 3,
    signal: quote, why: quote, confidence: 'high', event_date: new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10), date_status: 'verified',
    review_reason: null, enrichments: [...rows, routedDomain(domain)] }
  const contact = discoverContact(lead as never)
  assert.equal(contact?.email?.address, `growth@${domain}`)
  assert.equal(contact?.companyInbox, true)
  assert.equal(contact?.person, null, 'nobody is made up')
  assert.equal(discoverState(lead as never), 'no_contact', '#2606, #2704: with nobody named, a company inbox does not make the lead Ready')
  assert.equal(leadCardSummary(lead as never).contactNoPerson, `growth@${domain} (shared inbox)`)
})
