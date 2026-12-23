import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

// #2259: minimized public contact pages and publisher records. The Canadian
// directory also prints the street and postal code; the site writes the suite differently.
const konverge = {
  company: 'Konverge Digital Solutions',
  sourceTitle: 'Konverge Digital Solutions - 400 University Ave Suite 103-A, Toronto, ON | ProfileCanada.com',
  site: 'konverge.com',
  source: 'https://www.profilecanada.com/companydetail.cfm?company=232283_Konverge_Digital_Solutions_Toronto_ON',
  street: '400 University Avenue, Suite 103, Toronto, ON, M5G 1S5',
  quote: '400 University Ave Suite 103-A, Toronto, ON, M5G 1S5',
  email: 'info@konverge.com',
}
const orca = {
  company: 'Software Orca',
  sourceTitle: 'Software Orca - Mobile App Development Company in Dallas',
  site: 'softwareorca.com',
  source: 'https://reviews.birdeye.com/software-orca-mobile-app-development-company-in-dallas-176070395687761',
  street: '1341 W Mockingbird Ln suite 600w, Dallas, TX 75247',
  quote: '1341 W Mockingbird Ln #600W, Dallas, TX, 75247, United States',
  email: 'hello@softwareorca.com',
}
type Fixture = typeof konverge

async function run(fixture: Fixture, where: string[], { linked = false, quote = fixture.quote, heading = 'Address', otherSection = '' } = {}) {
  const { company, sourceTitle, site, source, street, email } = fixture
  const contact = `https://${site}/contact-us/`
  const href = linked ? `<a href="https://www.${site}/">www.${site}/</a>` : ''
  const get: Get = async url => {
    const request = new URL(url)
    let body: string | undefined
    if (url === source) body = `<title>${sourceTitle}</title>${href}<p>${quote}</p>`
    if (request.hostname === site) {
      if (request.pathname === '/robots.txt') body = 'User-agent: *\nDisallow:'
      if (request.pathname === '/') body = `<h1>${company}</h1><a href="${contact}">Contact us</a>`
      if (url === contact) body = `<h1>Contact us</h1>${otherSection}<h3>${heading}</h3><p>${street}</p><h3>General inquiries</h3><p><a href="mailto:${email}">${email}</a></p>`
    }
    return { status: body === undefined ? 404 : 200, body: body ?? '', finalUrl: url }
  }
  const db = new Database(':memory:')
  try {
    migrateScan(db)
    migrateConnectors(db)
    const job = createQueryJob(db, 'tenant', { query: `Find software companies in ${where.join(', ')}` })
    db.prepare("UPDATE scan_jobs SET icp = ?, icp_inferred = 2, status = 'running' WHERE id = ?").run(JSON.stringify({ where }), job)
    db.prepare(`INSERT INTO leads (id,scan_job_id,company,signal,source_url,evidence_excerpt,confidence,score)
      VALUES ('lead',?,?,?,?,?,90,85)`).run(job, company, 'Software development services', source, quote)
    await crawlJob(db, 'tenant', job, { get, gapMs: 0, env: { SITECRAWL_ENABLED: '1' }, companyFirstContacts: true,
      textSites: linked ? [] : [{ leadId: 'lead', company, website: site }] })
    return db.prepare(`SELECT kind, value, source_url FROM lead_enrichments
      WHERE kind IN ('domain', 'domain_check', 'company_route') ORDER BY kind`).all()
  } finally { db.close() }
}

const kept = ({ site, email, source }: Fixture, basis: 'name_probe' | 'evidence_link_domain_label') => {
  const contact = `https://${site}/contact-us/`
  return [
    { kind: 'company_route', value: email, source_url: contact },
    { kind: 'domain', value: `${site}|${basis}`, source_url: basis === 'name_probe' ? `https://${site}/` : source },
    { kind: 'domain_check', value: `${site}|identity_checked`, source_url: contact },
  ]
}

test('#2259: a Canada-wide publisher link keeps the inbox when the company prints a provincial postal address', async () => {
  assert.deepEqual(await run(konverge, ['Canada'], { linked: true, quote: 'Konverge Digital Solutions' }), kept(konverge, 'evidence_link_domain_label'))
})

test('#2259: a US-wide guess keeps the inbox when its ZIP address matches the directory evidence', async () => {
  assert.deepEqual(await run(orca, ['United States']), kept(orca, 'name_probe'))
})

test('#2259: a name-only guess cannot use the same in-country address without an independent tie', async () => {
  assert.deepEqual(await run(konverge, ['Canada'], { quote: 'Konverge Digital Solutions' }), [])
})

test('#2259: a guess does not use a directory address that gives another suite at the same street and postal code', async () => {
  assert.deepEqual(await run(konverge, ['Canada']), [])
})

test('#2259: a linked Canadian office is not proof of the United States', async () => {
  assert.deepEqual(await run(konverge, ['United States'], { linked: true }), [])
})

test('#2259: an address nested under a client heading is not the site owner’s office', async () => {
  assert.deepEqual(await run(konverge, ['Canada'], { linked: true, otherSection: '<h2>Clients</h2>' }), [])
})
