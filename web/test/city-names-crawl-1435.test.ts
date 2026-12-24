// #1435 at the website read: a guessed company site whose own About page places the company in the city's own-language name
// keeps its published email for a lead in that city. Before, the place check read München as another place than Munich and the
// email was refused (contact_location_mismatch / contact_location_unconfirmed, the largest email losses on #2259).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads, migrateConnectors } from '../lib/connectors/store.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

// Anonymized: the company and domain are made up. The homepage names no city, so the About page decides where the company is.
const domain = 'lindenhof-werkzeuge.example'
const mailbox = `vertrieb@${domain}`
const about = (city: string) => `<html><body><h1>About us</h1><p>Lindenhof Werkzeuge GmbH is headquartered in ${city}, Germany.</p></body></html>`

async function crawl(aboutPage: string, place: string) {
  const db = new Database(':memory:')
  try {
    migrateScan(db)
    migrateConnectors(db)
    const job = createQueryJob(db, 'tenant', { query: `Industrial tool makers hiring in ${place}` })
    db.prepare("UPDATE scan_jobs SET status = 'running', icp = ? WHERE id = ?").run(JSON.stringify({ where: [place], country: 'DE' }), job)
    db.prepare(`INSERT INTO leads (id, scan_job_id, company, signal, source_url, evidence_excerpt, confidence, score)
      VALUES ('lead', ?, 'Lindenhof Werkzeuge GmbH', 'Hiring a Key Account Manager', ?, 'Key Account Manager', 90, 85)`)
      .run(job, 'https://jobs.publisher.example/view/key-account-manager')
    const get: Get = async url => {
      const at = new URL(url)
      if (at.hostname !== domain) return null
      const body = at.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /'
        : at.pathname === '/' ? `<html><body><h1>Lindenhof Werkzeuge GmbH</h1><p>Tools for industry.</p><a href="/about-us">About us</a><a href="mailto:${mailbox}">${mailbox}</a></body></html>`
        : at.pathname === '/about-us' ? aboutPage : null
      return { status: body ? 200 : 404, body: body ?? '', finalUrl: url }
    }
    await crawlJob(db, 'tenant', job, { get, gapMs: 0, env: {}, findSites: async () => [domain], redirectOf: async () => null })
    const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
    return { contacts: rows.filter(row => row.kind === 'email').map(row => row.value), refusal: rows.find(row => row.kind === 'contact_rejected')?.value }
  } finally { db.close() }
}

test('#1435 a site whose own About page places it in München keeps its email for a Munich lead', async () => {
  const result = await crawl(about('München'), 'Munich, Germany')
  assert.deepEqual(result.contacts, [mailbox])
  assert.equal(result.refusal, undefined)
})

test('#1435 a site whose own About page places it in another German city is still refused for a Munich lead', async () => {
  const result = await crawl(about('Berlin'), 'Munich, Germany')
  assert.deepEqual(result.contacts, [])
  assert.match(result.refusal ?? '', /^contact rejected: location /)
})
