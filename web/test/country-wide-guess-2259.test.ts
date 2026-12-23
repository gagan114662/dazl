import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { crawlJob, domainBasisToken, type Get } from '../lib/connectors/sitecrawl.ts'
import { addEnrichment, enrichmentsForLeads, migrateConnectors } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { rerunLeadField } from '../lib/discover/rerun-field.ts'
import { domainReviewFor } from '../lib/outreach/domain-review.ts'
import { countryOnlyWithPostalRegions } from '../lib/scan/countries.ts'
import { setDomainReview } from '../lib/scan/domain-review-action.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

// Anonymized #2259 replay: the publisher and the namesake describe different
// businesses. The Dallas location passed the national check on the page with no mailbox.
const companyName = 'Example'
const interview = 'https://publisher.example/interviews/founder/'
const founderProof = `${companyName} is a startup discovery and intelligence platform.`
const namesakeHome = `<h1>${companyName}</h1><p>Find distressed property owners before anyone else.</p><p>Dallas, TX</p>`
const companySite = 'example.com'

// The Canadian case keeps the page's postal address shape and role mailbox.
// A successful first-party read, not the address alone, distinguishes the control.
const clinicProofUrl = `https://${companySite}/contact-us/`
const clinicAddress = '100 Example Street, North York, ON M3M 9Z9'
const clinicEmail = `info@${companySite}`
const clinicHome = `<h1>${companyName}</h1><address>${clinicAddress}</address><a href="mailto:${clinicEmail}">${clinicEmail}</a>`

function confirmSite(db: Database.Database, email: string, host: string, sourceUrl: string) {
  const date = '2026-12-22'
  const seen = { connector: 'sitecrawl', confidence: null, source_date: date, retrieved_at: Date.parse(date) / 1000 }
  addEnrichment(db, 'tenant', 'lead', { ...seen, kind: 'domain', value: `${host}|name_probe`, label: domainBasisToken('name_probe'), source_url: `https://${host}/` })
  addEnrichment(db, 'tenant', 'lead', { ...seen, kind: 'email', value: email, label: null, source_url: sourceUrl })
  const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead
  const binding = domainReviewFor({ id: 'lead' }, rows).binding ?? undefined
  assert.deepEqual(setDomainReview(db, 'tenant', 'lead', 'confirm', binding), { status: 'confirmed', domain: host })
}

async function checkSite({ where, company, proofUrl, proof, domain, home, source, reviewedEmail, onlySite }: {
  where: string[]; company: string; proofUrl: string; proof: string; domain: string; home: string; source?: string; reviewedEmail?: string; onlySite?: string
}) {
  const db = new Database(':memory:')
  try {
    migrateScan(db)
    migrateConnectors(db)
    const job = createQueryJob(db, 'tenant', { query: `${company} in ${where.join(', ')}` })
    db.prepare("UPDATE scan_jobs SET status = 'running', icp = ? WHERE id = ?").run(JSON.stringify({ where }), job)
    db.prepare(`INSERT INTO leads (id, scan_job_id, company, source_url, signal, evidence_excerpt, confidence, score)
      VALUES ('lead', ?, ?, ?, ?, ?, 90, 85)`).run(job, company, proofUrl, proof, proof)
    const get: Get = async url => {
      const u = new URL(url)
      const body = url === proofUrl ? source : u.hostname !== domain ? undefined
        : u.pathname === '/robots.txt' ? 'User-agent: *\nAllow: /'
        : u.pathname === '/' ? home : undefined
      return body === undefined ? null : { status: 200, body, finalUrl: url }
    }
    if (reviewedEmail) {
      const reviewedHost = reviewedEmail.split('@')[1]
      confirmSite(db, reviewedEmail, reviewedHost, proofUrl)
      db.prepare('UPDATE leads SET company_domain = ? WHERE id = ?').run(reviewedHost, 'lead')
    }
    // A full refresh withdraws the email evidence the review is bound to.
    const phoneOnlyIds = reviewedEmail ? new Set(['lead']) : undefined
    await crawlJob(db, 'tenant', job, { get, env: {}, gapMs: 0, companyFirstContacts: true, phoneOnlyIds,
      ...(onlySite ? { onlySite, textSites: [{ leadId: 'lead', company, website: onlySite }] } : {}) })
    const lead = db.prepare('SELECT company, company_domain FROM leads WHERE id = ?').get('lead')
    const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
    const attached = rows.filter(row => row.connector === 'sitecrawl' &&
      ['domain', 'domain_check', 'contact', 'person', 'email', 'phone', 'company_phone', 'company_route'].includes(row.kind))
      .map(row => ({ kind: row.kind, value: row.value, source: row.source_url }))
    return { lead, attached }
  } finally { db.close() }
}

test('#2259 a US-wide search does not save the real-estate namesake as the founder discovery website', async () => {
  const result = await checkSite({ where: ['United States'], company: companyName, proofUrl: interview,
    proof: founderProof, domain: companySite, home: namesakeHome, source: `<p>${founderProof}</p>` })
  assert.deepEqual(result, { lead: { company: companyName, company_domain: null }, attached: [] })
})

const clinicLead = { company: companyName, proofUrl: clinicProofUrl, proof: companyName, domain: companySite, home: clinicHome }

test('#2259 a Canada-wide search does not attach a mailbox based on the name and a national place match', async () => {
  const result = await checkSite({ ...clinicLead, where: ['Canada'] })
  assert.deepEqual(result, { lead: { company: companyName, company_domain: null }, attached: [] })
})

for (const { where, source, basis, home } of [
  { where: ['Canada'], source: clinicHome, basis: 'evidence_own_domain', home: clinicHome },
  { where: ['North York, Ontario, Canada'], source: undefined, basis: 'name_probe', home: clinicHome },
  { where: ['Ontario', 'Canada'], source: undefined, basis: 'name_probe', home: `<p>${companyName}, Ontario.</p>${clinicHome}` },
]) {
  test(`#2259 preserves the ${where.join(', ')} mailbox when the existing ${basis} check passes`, async () => {
    const result = await checkSite({ ...clinicLead, where, source, home })
    assert.deepEqual(result.lead, { company: companyName, company_domain: companySite })
    assert.ok(result.attached.some(row => row.kind === 'domain' && row.value === `${companySite}|${basis}`), JSON.stringify(result.attached))
    assert.ok(result.attached.some(row => row.kind === 'company_route' && row.value === clinicEmail && row.source === `https://${companySite}/`), JSON.stringify(result.attached))
  })
}

const shortCompany = 'QXV'
const shortDomain = 'qxv.example'
const shortInbox = `info@${shortDomain}`
const targetedLead = { where: ['Canada'], company: shortCompany, proofUrl: `https://${shortDomain}/news/clinic-opening`,
  proof: `${shortCompany} is opening a clinic in North York.`, domain: shortDomain, onlySite: shortDomain,
  home: `<h1>${shortCompany}</h1><address>${clinicAddress}</address><a href="mailto:${shortInbox}">${shortInbox}</a>` }

test('#2259 a Canada-wide targeted read keeps a short-name company mailbox with fresh first-party proof', async () => {
  const result = await checkSite({ ...targetedLead, source: `<h1>${targetedLead.proof}</h1>` })
  assert.deepEqual(result.lead, { company: shortCompany, company_domain: shortDomain })
  assert.ok(result.attached.some(row => row.kind === 'domain' && row.value === `${shortDomain}|name_probe`), JSON.stringify(result.attached))
  assert.ok(result.attached.some(row => row.kind === 'company_route' && row.value === shortInbox && row.source === `https://${shortDomain}/`), JSON.stringify(result.attached))
})

test('#2259 a Canada-wide targeted read does not keep a probe when its proof page cannot be read', async () => {
  const result = await checkSite(targetedLead)
  assert.deepEqual(result, { lead: { company: shortCompany, company_domain: null }, attached: [] })
})

test('#2259 a multi-country search uses the guard only when all countries support it', () => {
  assert.equal(countryOnlyWithPostalRegions(['United States', 'Canada']), true)
  assert.equal(countryOnlyWithPostalRegions(['United States', 'Denmark']), false)
})

test('#2259 a current review lets a Canada-wide phone refresh check the same website', async () => {
  const result = await checkSite({ ...clinicLead, where: ['Canada'], reviewedEmail: clinicEmail })
  assert.deepEqual(result.lead, { company: companyName, company_domain: companySite })
  assert.ok(result.attached.some(row => row.kind === 'domain_check' && row.value === `${companySite}|identity_checked`), JSON.stringify(result.attached))
})

for (const reviewed of [true, false]) {
  test(`#2259 a Canada-wide saved lead ${reviewed ? 'can' : 'cannot'} find an inbox on an off-source probe ${reviewed ? 'with' : 'without'} a current review`, async () => {
    const db = new Database(':memory:')
    try {
      migrateAllSqlite(db)
      const job = createQueryJob(db, 'tenant', { query: 'Clinics in Canada' })
      db.prepare("UPDATE scan_jobs SET status = 'running', icp = ? WHERE id = ?").run(JSON.stringify({ where: ['Canada'] }), job)
      db.prepare(`INSERT INTO leads (id, scan_job_id, company, company_domain, source_kind, source_url, signal, evidence_excerpt, confidence, score)
        VALUES ('lead', ?, ?, ?, 'discover', ?, ?, ?, 90, 85)`).run(job, companyName, companySite, interview, companyName, companyName)
      db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job)
      if (reviewed) confirmSite(db, clinicEmail, companySite, `https://${companySite}/`)
      const get: Get = async raw => {
        const u = new URL(raw)
        if (u.hostname !== companySite) return null
        if (u.pathname === '/robots.txt') return { status: 200, body: 'User-agent: *\nAllow: /', finalUrl: raw }
        return u.pathname === '/' ? { status: 200, body: clinicHome, finalUrl: raw } : null
      }
      const result = await rerunLeadField(db, 'tenant', 'lead', 'email', { get, env: {}, gapMs: 0 })
      const expected = reviewed ? { status: 'found', value: clinicEmail, source_url: `https://${companySite}/` }
        : { status: 'nothing_new', value: null, source_url: null }
      assert.deepEqual(result, { ...expected, field: 'email', job_id: job, cost_usd: 0 })
      const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
      assert.deepEqual(rows.filter(row => row.connector === 'discover' && row.kind === 'email').map(row => row.value), reviewed ? [clinicEmail] : [])
    } finally { db.close() }
  })
}
