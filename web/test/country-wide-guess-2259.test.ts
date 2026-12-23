import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { crawlJob, domainBasisToken, type Get } from '../lib/connectors/sitecrawl.ts'
import { addEnrichment, enrichmentsForLeads, migrateConnectors } from '../lib/connectors/store.ts'
import { domainReviewFor } from '../lib/outreach/domain-review.ts'
import { setDomainReview } from '../lib/scan/domain-review-action.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

// #2259 replay: the founder-discovery lead was given the real-estate namesake's
// domain. Keep the Dallas text that passed the national place check, not a mailbox
// the namesake did not publish. The publisher identifies the intended Frontrun.
const interview = 'https://mixergy.com/interviews/claude-built-him-a-business-grok-bot-runs-it/amp/'
const founderProof = 'Jon Gall is the founder of Frontrun, a startup discovery and intelligence platform'
const texasSite = 'frontrun.com'
const texasHome = '<h1>Frontrun Dibs</h1><p>Dibs finds distressed owners before anyone else.</p><p>Dallas, TX</p>'

// The clinic publishes this address and mailbox at /contact-us/. With no proof
// page available, the same homepage address cannot identify it by itself.
const clinic = 'Keele Sheppard Dentistry'
const clinicSite = 'keeleshepparddentistry.com'
const clinicProofUrl = `https://${clinicSite}/contact-us/`
const clinicAddress = '2800 Keele Street, North York, ON M3M 0B8'
const clinicEmail = `info@${clinicSite}`
const clinicHome = `<h1>${clinic}</h1><address>${clinicAddress}</address><a href="mailto:${clinicEmail}">${clinicEmail}</a>`

async function checkSite({ where, company, proofUrl, proof, domain, home, source, reviewedEmail }: {
  where: string[]; company: string; proofUrl: string; proof: string; domain: string; home: string; source?: string; reviewedEmail?: string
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
      const date = '2026-12-22'
      const seen = { connector: 'sitecrawl', confidence: null, source_date: date, retrieved_at: Date.parse(date) / 1000 }
      addEnrichment(db, 'tenant', 'lead', { ...seen, kind: 'domain', value: `${reviewedHost}|name_probe`, label: domainBasisToken('name_probe'), source_url: `https://${reviewedHost}/` })
      addEnrichment(db, 'tenant', 'lead', { ...seen, kind: 'email', value: reviewedEmail, label: null, source_url: proofUrl })
      const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead
      const binding = domainReviewFor({ id: 'lead' }, rows).binding ?? undefined
      assert.deepEqual(setDomainReview(db, 'tenant', 'lead', 'confirm', binding), { status: 'confirmed', domain: reviewedHost })
    }
    await crawlJob(db, 'tenant', job, { get, env: {}, gapMs: 0, companyFirstContacts: !reviewedEmail })
    const lead = db.prepare('SELECT company, company_domain FROM leads WHERE id = ?').get('lead')
    const rows = enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
    const attached = rows.filter(row => row.connector === 'sitecrawl' &&
      ['domain', 'domain_check', 'contact', 'person', 'email', 'phone', 'company_phone', 'company_route'].includes(row.kind))
      .map(row => ({ kind: row.kind, value: row.value, source: row.source_url }))
    return { lead, attached }
  } finally { db.close() }
}

test('#2259 a US-wide search does not save the real-estate namesake as the founder discovery website', async () => {
  const result = await checkSite({ where: ['United States'], company: 'Frontrun', proofUrl: interview,
    proof: founderProof, domain: texasSite, home: texasHome, source: `<p>${founderProof}</p>` })
  assert.deepEqual(result, { lead: { company: 'Frontrun', company_domain: null }, attached: [] })
})

const clinicLead = { company: clinic, proofUrl: clinicProofUrl, proof: clinic, domain: clinicSite, home: clinicHome }

test('#2259 a Canada-wide search does not attach a mailbox based on the name and a national place match', async () => {
  const result = await checkSite({ ...clinicLead, where: ['Canada'] })
  assert.deepEqual(result, { lead: { company: clinic, company_domain: null }, attached: [] })
})

for (const { where, source, basis, home } of [
  { where: ['Canada'], source: clinicHome, basis: 'evidence_own_domain', home: clinicHome },
  { where: ['North York, Ontario, Canada'], source: undefined, basis: 'name_probe', home: clinicHome },
  { where: ['Ontario', 'Canada'], source: undefined, basis: 'name_probe', home: `<p>${clinic}, Ontario.</p>${clinicHome}` },
]) {
  test(`#2259 preserves the ${where.join(', ')} mailbox when the existing ${basis} check passes`, async () => {
    const result = await checkSite({ ...clinicLead, where, source, home })
    assert.deepEqual(result.lead, { company: clinic, company_domain: clinicSite })
    assert.ok(result.attached.some(row => row.kind === 'domain' && row.value === `${clinicSite}|${basis}`), JSON.stringify(result.attached))
    assert.ok(result.attached.some(row => row.kind === 'company_route' && row.value === clinicEmail && row.source === `https://${clinicSite}/`), JSON.stringify(result.attached))
  })
}

test('#2259 a current review ties the guessed website to the same Canada-wide lead', async () => {
  const result = await checkSite({ ...clinicLead, where: ['Canada'], reviewedEmail: clinicEmail })
  assert.deepEqual(result.lead, { company: clinic, company_domain: clinicSite })
  assert.ok(result.attached.some(row => row.kind === 'domain_check' && row.value === `${clinicSite}|identity_checked`), JSON.stringify(result.attached))
})
