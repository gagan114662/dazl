import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads, migrateConnectors } from '../lib/connectors/store.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

// #2259 contact replay: this anonymized fixture preserves the office list structure and postal-address formats.
// The fixture puts the role inbox on the homepage to isolate the location gate.
const domain = 'tandemharboursecurity.example'
const aboutUrl = `https://${domain}/about`
const mailbox = `sales@${domain}`
const sanFrancisco = '1250 Lantern Avenue, Suite 205, San Francisco, CA 94107'
const austin = '870 Canal Avenue, 6th floor, Austin, TX 78701'
const directory = `<p>Offices</p><ul>
  <li><span>San Francisco</span><a><address><span>1250 Lantern Avenue, Suite 205</span><span>San Francisco, CA 94107</span></address></a></li>
  <li><span>Austin</span><a><address><span>870 Canal Avenue, 6th floor</span><span>Austin, TX 78701</span></address></a></li>
</ul>`
const headingDirectory = (heading: string) => `<h2>${heading}</h2>
  <h3>San Francisco</h3><p>${sanFrancisco}</p>
  <h3>Austin</h3><p>${austin}</p>`

async function crawl(about: string, place = 'San Francisco, CA', aboutPath = '/about') {
  const db = new Database(':memory:')
  try {
    migrateScan(db)
    migrateConnectors(db)
    const job = createQueryJob(db, 'tenant', { query: `Security infrastructure companies hiring in ${place}` })
    db.prepare("UPDATE scan_jobs SET status = 'running', icp = ? WHERE id = ?")
      .run(JSON.stringify({ where: [place], country: 'US' }), job)
    db.prepare(`INSERT INTO leads (id, scan_job_id, company, signal, source_url, evidence_excerpt, confidence, score)
      VALUES ('lead', ?, 'Tandem Harbour Security', 'Hiring an Enterprise Account Executive', ?, 'Enterprise Account Executive', 90, 85)`)
      .run(job, 'https://jobs.publisher.example/view/enterprise-account-executive')
    const get: Get = async url => {
      const page = new URL(url)
      if (page.hostname !== domain) return null
      const body = page.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /'
        : page.pathname === '/' ? `<h1>Tandem Harbour Security</h1><p>Identity security for developers, machines, and AI agents.</p><a href="${aboutPath}">About</a><a href="mailto:${mailbox}">${mailbox}</a>`
        : page.pathname === aboutPath ? `<main><h1>About Tandem Harbour Security</h1>${about}</main>` : null
      return { status: body ? 200 : 404, body: body ?? '', finalUrl: url }
    }
    await crawlJob(db, 'tenant', job, { get, gapMs: 0, env: {}, findSites: async () => [domain], redirectOf: async () => null })
    const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
    return {
      contacts: rows.filter(row => row.kind === 'email' || row.kind === 'person').map(row => row.value),
      proof: rows.find(row => row.kind === 'domain_check'),
      refusal: rows.find(row => row.kind === 'contact_rejected')?.value,
    }
  } finally { db.close() }
}

test('#2259 a guessed site keeps its email and cites only the matching office from its About list', async t => {
  const result = await crawl(directory)
  t.diagnostic(JSON.stringify({ contacts: result.contacts, proof: result.proof?.source_url, label: result.proof?.label, refusal: result.refusal }))
  assert.deepEqual(result.contacts, [mailbox])
  assert.equal(result.proof?.source_url, aboutUrl)
  assert.match(result.proof?.label ?? '', /San Francisco: 1250 Lantern Avenue, Suite 205/)
  assert.doesNotMatch(result.proof?.label ?? '', /Austin/)
  assert.equal(result.refusal, undefined)
})

test('#2259 city headings under the company office heading can also place a guessed site', async () => {
  const result = await crawl(headingDirectory('Our offices'), 'Austin, TX')
  assert.deepEqual(result.contacts, [mailbox])
  assert.match(result.proof?.label ?? '', /Austin: 870 Canal Avenue/)
})

test('#2259 an About office heading can spell out the requested postal region', async () => {
  const about = headingDirectory('Our offices').replace('<h3>Austin</h3>', '<h3>Austin, Texas</h3>')
  const result = await crawl(about, 'Austin, TX')
  assert.deepEqual(result.contacts, [mailbox])
  assert.equal(result.proof?.source_url, aboutUrl)
  assert.match(result.proof?.label ?? '', /Austin, Texas: 870 Canal Avenue/)
})

test('#2259 a dotted postal abbreviation in an About office heading still places a guessed site', async () => {
  const about = '<h2>Our offices</h2><h3>Albany, N.Y.</h3><address>420 Lantern Avenue, Albany, NY 12207</address>'
  const result = await crawl(about, 'Albany, NY')
  assert.deepEqual(result.contacts, [mailbox])
  assert.equal(result.proof?.source_url, aboutUrl)
  assert.match(result.proof?.label ?? '', /Albany, N\.Y\.: 420 Lantern Avenue/)
})

test('#2259 a conflicting region in an About office heading prevents location proof', async () => {
  const about = headingDirectory('Our offices').replace('<h3>Austin</h3>', '<h3>Austin, Pennsylvania</h3>')
  const result = await crawl(about, 'Austin, TX')
  assert.deepEqual(result.contacts, [])
  assert.equal(result.proof, undefined)
  assert.match(result.refusal ?? '', /location unconfirmed/)
})

for (const [heading, about] of [
  ['Our partners', headingDirectory('Our partners')],
  ['Clients', `<section><header><h2>Clients</h2></header><div>${directory}</div></section>`],
  ['a client eyebrow wrapped with an office heading', `<section><header><p>Clients</p><h2>Locations</h2></header><ul>${directory.replace(/^<p>Offices<\/p><ul>|<\/ul>$/g, '')}</ul></section>`],
  ['a client heading with a subtitle', `<section><div><h2>Our clients</h2><p>Teams we serve</p></div><div>${directory}</div></section>`],
] as const) {
  test(`#2259 an address under ${heading} does not place a guessed site`, async t => {
    const result = await crawl(about)
    t.diagnostic(JSON.stringify({ contacts: result.contacts, proof: result.proof?.source_url, refusal: result.refusal }))
    assert.deepEqual(result.contacts, [])
    assert.equal(result.proof, undefined)
    assert.match(result.refusal ?? '', /location unconfirmed/)
  })
}

test('#2259 a nested About page for partners cannot place the company', async () => {
  const result = await crawl(directory, 'San Francisco, CA', '/partners/about')
  assert.deepEqual(result.contacts, [])
  assert.equal(result.proof, undefined)
  assert.match(result.refusal ?? '', /location unconfirmed/)
})

test('#2259 a city in an office heading and street name does not override the postal city', async () => {
  const result = await crawl(headingDirectory('Our offices').replace(austin, '1950 Austin St, Houston, TX 77002'), 'Austin, TX')
  assert.deepEqual(result.contacts, [])
  assert.equal(result.proof, undefined)
  assert.match(result.refusal ?? '', /location unconfirmed/)
})
