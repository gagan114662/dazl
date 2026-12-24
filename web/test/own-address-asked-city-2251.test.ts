// Refs #2251: a hiring lead's own website must be read for its contact. A request that names a city and its state
// ("in Lakeside, TX") is stored with the city alone, and the website read then took the agency's own footer address in that
// very city (street and city on separate lines, "Lakeside, TX 75032") for an address elsewhere and refused the site, so the
// lead kept no website and no contact.
// Made-up companies and pages; their shapes follow a real job-board posting and the agency homepage it names.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { crawlJob, ownAddressElsewhere, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { discoverContact } from '../lib/discover/card.ts'
import { carryCrawledContact } from '../lib/scan/runner.ts'
import { createQueryJob } from '../lib/scan/store.ts'

const board = 'https://northlight-creative.jobs.example/'
const origin = 'https://nlc.example', inbox = 'hello@nlc.example'
const quote = 'Northlight Creative is an independent brand agency in Lakeside, Texas.'
const footer = `<footer><p>Northlight HQ</p><p>48 Mill Street</p><p>Lakeside, TX 75032</p><a href="mailto:${inbox}">${inbox}</a></footer>`
const posting = `<title>Careers at Northlight Creative</title><h1>Northlight Creative</h1><p>${quote}</p><h2>Account Director</h2>` +
  `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'JobPosting', title: 'Account Director',
    datePosted: '2026-12-01', hiringOrganization: { '@type': 'Organization', name: 'Northlight Creative', sameAs: 'https://www.nlc.example/' } })}</script>`
const home = `<title>Northlight Creative | Brand agency</title><h1>Northlight Creative</h1><p>We build brands people remember.</p>${footer}`
const get: Get = async raw => {
  const u = new URL(raw)
  const body = raw === board ? posting : u.origin !== origin ? '' : u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /'
    : u.pathname === '/' ? home : ''
  return { status: body ? 200 : 404, body, finalUrl: raw }
}

test('#2251: an own website whose address is in the requested city is kept, and the inbox it prints reaches the card', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createQueryJob(db, 'owner', { query: 'Marketing agencies in Lakeside, TX that are hiring', seller: 'Recruiting for agencies' })
  db.prepare("UPDATE scan_jobs SET status='running', attempts=1 WHERE id=?").run(job)
  db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Northlight Creative','discover',?,?,?,90,80)")
    .run(job, quote, board, quote)
  await crawlJob(db, 'owner', job, { get, env: {}, gapMs: 0, companyFirstContacts: true })
  const rows = (enrichmentsForLeads(db, 'owner', ['lead']).lead ?? []).filter(row => row.connector === 'sitecrawl')
  assert.deepEqual(rows.filter(row => row.kind === 'contact_rejected').map(row => row.value), [], 'the agency’s own site is not refused')
  assert.equal(db.prepare('SELECT company_domain FROM leads WHERE id = ?').pluck().get('lead'), 'nlc.example')
  carryCrawledContact(db, 'owner', 'lead', null, () => false)
  const card = discoverContact({ source_kind: 'discover', name: null, company_domain: 'nlc.example', enrichments: enrichmentsForLeads(db, 'owner', ['lead']).lead ?? [] })
  assert.equal(card?.email?.address, inbox)
  assert.equal(card?.companyInbox, true)
})

test('#2251: a site whose only address is in another city or another state stays a business elsewhere', () => {
  assert.equal(ownAddressElsewhere('Northlight Creative, 21 Harbor Road, Fairview, TX 75069', ['lakeside']), true, 'another city, and the request names no state')
  assert.equal(ownAddressElsewhere('Northlight Creative, 21 Harbor Road, Lakeside, MN 55001', ['Lakeside, TX']), true, 'the requested city’s name in another state')
  assert.equal(ownAddressElsewhere('Northlight Creative, 21 Harbor Road, New York, NY 10001', ['york']), true, 'a longer city name that ends with the requested one')
  assert.equal(ownAddressElsewhere('Northlight Creative, 21 Harbor Road, Lakeside, TX 75032', ['lakeside']), false, 'the requested city itself')
})

test('#2251: a street line ending in any common street type still leaves the requested city readable', () => {
  for (const street of ['48 Harbor Court', '48 Harbor Ct', '9 Elm Terrace', '3 Old Mill Circle', '700 Ridge Trail', '12 Bay Pkwy', '5 Main Hwy']) {
    assert.equal(ownAddressElsewhere(`Northlight HQ ${street} Lakeside, TX 75032`, ['lakeside']), false, street)
  }
})

// Review of this fix: crediting the requested city made a name-only domain guess take a same-name company in a same-name city in
// another state, with its inbox. The request is stored as the bare city, so for a guess the city alone cannot place the site.
test('#2251: a name-only guess whose only address is the requested city’s name in another state is refused, with no inbox', async t => {
  const said = 'Quillmere Brand Studio is hiring an account director in Lakeside, Texas.'
  const guess = 'quillmerebrandstudio.com', namesakeInbox = `hello@${guess}`
  const intro = '<title>Quillmere Brand Studio</title><h1>Quillmere Brand Studio</h1><p>Brand strategy and design for growing companies.</p>'
  const shapes: [string, Record<string, string>][] = [
    ['its homepage footer', { '/': `${intro}<footer><p>21 Harbor Road</p><p>Lakeside, MN 55001</p><a href="mailto:${namesakeInbox}">${namesakeInbox}</a></footer>` }],
    ['its contact page', { '/': `${intro}<a href="/contact">Contact</a>`,
      '/contact': `<h1>Contact</h1><p>Quillmere Brand Studio, 21 Harbor Road, Lakeside, MN 55001</p><a href="mailto:${namesakeInbox}">${namesakeInbox}</a>` }],
  ]
  for (const [shape, pages] of shapes) {
    const db = new Database(':memory:')
    t.after(() => db.close())
    migrateAllSqlite(db)
    const job = createQueryJob(db, 'owner', { query: 'Marketing agencies in Lakeside, TX that are hiring', seller: 'Recruiting for agencies' })
    db.prepare("UPDATE scan_jobs SET status='running', attempts=1 WHERE id=?").run(job)
    db.prepare("INSERT INTO leads (id,scan_job_id,company,source_kind,signal,source_url,evidence_excerpt,confidence,score) VALUES ('lead',?,'Quillmere Brand Studio','discover',?,?,?,90,80)")
      .run(job, said, board, said)
    const fetched: string[] = []
    const guessGet: Get = async raw => {
      const u = new URL(raw), host = u.hostname.replace(/^www\./, '')
      fetched.push(`${host}${u.pathname}`)
      const body = raw === board ? `<h1>Account Director</h1><p>${said}</p>` : host !== guess ? ''
        : u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /' : pages[u.pathname] ?? ''
      return { status: body ? 200 : 404, body, finalUrl: raw }
    }
    await crawlJob(db, 'owner', job, { get: guessGet, env: {}, gapMs: 0, companyFirstContacts: true, redirectOf: async () => null })
    for (const path of Object.keys(pages)) assert.ok(fetched.includes(`${guess}${path}`), `${shape}: the crawl guessed the namesake’s site and read ${path}`)
    assert.equal(db.prepare('SELECT company_domain FROM leads WHERE id = ?').pluck().get('lead'), null, shape)
    const rows = enrichmentsForLeads(db, 'owner', ['lead']).lead ?? []
    assert.deepEqual(rows.filter(row => row.value.includes(guess)).map(row => `${row.kind}:${row.value}`), [], `${shape}: nothing from the namesake reaches the lead`)
  }
})
