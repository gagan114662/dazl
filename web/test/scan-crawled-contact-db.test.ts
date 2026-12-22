import assert from 'node:assert/strict'
import { addEnrichmentTx, type Enrichment } from '../lib/connectors/store.ts'
import type { Db } from '../lib/db/client.ts'
import { carryCrawledContact } from '../lib/scan/crawled-contact.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { createQueryJob, finishJob, listLeads } from '../lib/scan/store-db.ts'
import { bothEngines } from './helpers/engines.ts'

const tenant = 'dayton-payroll', neighbor = 'toledo-payroll'
const site = 'https://harborfreight.example.test'
const date = '2026-12-11', at = Date.parse(date) / 1000
const stamp = { connector: 'sitecrawl', label: null, confidence: null, source_date: date, retrieved_at: at }
const person = 'Dana Ruiz, Payroll Manager', ownAddress = 'dana.ruiz@harborfreight.example.test', inbox = 'office@harborfreight.example.test'
const buyerPage = `${site}/team/dana-ruiz`, contactsPage = `${site}/contact`

async function crawledLead(db: Db) {
  const id = await createQueryJob(db, tenant, { query: 'Find Ohio freight companies hiring payroll specialists in the past 30 days' }, at)
  const job = await bindPendingScan(db, id, tenant, { live: true, build: null }, at)
  assert.ok(job)
  assert.equal((await finishJob(db, job, { status: 'done', error: null, now: at, leads: [{
    name: '', company: 'Harbor Freight Supply', contact: null, signal: 'Hiring a payroll specialist', source_url: `${site}/careers/payroll`,
    evidence_excerpt: 'Harbor Freight Supply is hiring a payroll specialist.', score: 85, event_date: null, date_status: null,
    retrieved_at: at, confidence: 80, dedup_key: 'harbor-freight-supply', source_kind: 'discover',
  }] })).owned, true)
  const [lead] = await listLeads(db, tenant, id)
  assert.ok(typeof lead?.id === 'string', 'published lead has a string id')
  return lead.id
}

const shown = (db: Db, lead: string, owner: string) => db.all(`SELECT kind, value, label, source_url FROM lead_enrichments
  WHERE tenant_id = ? AND lead_id = ? AND connector = 'discover' ORDER BY kind, value`, [owner, lead])

bothEngines('#2259: replaying a website contact transfer preserves one inbox and the buyer tied to the same page', async ({ db }) => {
  const lead = await crawledLead(db)
  await db.tx(function* (t) {
    const observations: Enrichment[] = [
      { ...stamp, kind: 'company_route', value: inbox, source_url: contactsPage },
      { ...stamp, kind: 'person', value: person, source_url: buyerPage },
      { ...stamp, kind: 'email', value: ownAddress, source_url: buyerPage },
      { ...stamp, kind: 'email', value: 'sales@harborfreight.example.test', source_url: `${site}/sales` },
    ]
    for (const row of observations) yield* addEnrichmentTx(t, tenant, lead, row)
  })
  for (let replay = 0; replay < 2; replay++) await carryCrawledContact(db, tenant, lead, null, () => false)
  assert.deepEqual(await shown(db, lead, tenant), [
    { kind: 'email', value: ownAddress, label: 'email verified on source page', source_url: buyerPage },
    { kind: 'email', value: inbox, label: 'company inbox printed on its own website', source_url: contactsPage },
    { kind: 'person', value: person, label: null, source_url: buyerPage },
  ])
})

bothEngines('#2259: an old detached crawl row cannot grant another workspace ownership of a contact transfer', async ({ db }) => {
  const lead = await crawledLead(db)
  await db.tx(t => addEnrichmentTx(t, neighbor, lead, { ...stamp, kind: 'company_route', value: inbox, source_url: contactsPage }))
  await carryCrawledContact(db, neighbor, lead, null, () => false)
  assert.deepEqual(await shown(db, lead, neighbor), [])
})

bothEngines('#2259: a completed search can carry its own crawl receipt but not another search’s receipt', async ({ db }) => {
  const lead = await crawledLead(db), otherLead = await crawledLead(db)
  const claimOf = (id: string) => db.get<{ id: string; user_id: string; attempts: number }>(`SELECT j.id, j.user_id, j.attempts
    FROM scan_jobs j JOIN leads l ON l.scan_job_id = j.id WHERE l.id = ?`, [id])
  const job = await claimOf(lead), other = await claimOf(otherLead)
  assert.ok(job && other)
  assert.notEqual(job.id, other.id)
  await db.tx(t => addEnrichmentTx(t, tenant, lead, { ...stamp, kind: 'company_route', value: inbox, source_url: contactsPage }))
  await carryCrawledContact(db, tenant, lead, null, () => false, undefined, other)
  assert.deepEqual(await shown(db, lead, tenant), [])
  await carryCrawledContact(db, tenant, lead, null, () => false, undefined, job)
  assert.deepEqual(await shown(db, lead, tenant), [
    { kind: 'email', value: inbox, label: 'company inbox printed on its own website', source_url: contactsPage },
  ])
})
