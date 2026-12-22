import test from 'node:test'
import assert from 'node:assert/strict'
import { pgDb, type Db } from '../lib/db/client.ts'
import { runPgMigrations } from '../lib/db/migrate-pg.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { writeMemory } from '../lib/memory.ts'
import { bindPendingScan } from '../lib/scan/lifecycle-sql.ts'
import { streamDiscoveryLeadProgress, withdrawDiscoveryLead, type Job } from '../lib/scan/runner.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { createQueryJob, listLeads } from '../lib/scan/store-db.ts'
import { freshSchema, PG_URL, pgSkip } from './helpers/pg-test.ts'

const tenant = 'lakefront-inventory'
const other = 'riverview-inventory'
const domain = 'alderbrook.example.test'
const published: CheckedLead = {
  company: 'Alderbrook Joinery', domain, person: null, title: null, person_source_url: null, email: null,
  email_source_url: null, linkedin_url: null, confidence: 'medium',
  signal: 'Alderbrook Joinery is opening a second showroom.',
  evidence_quote: 'Alderbrook Joinery is opening a second showroom.',
  evidence_url: `https://${domain}/press/new-showroom`, why: 'A second showroom adds another inventory location.',
  signal_date: null, date: null, date_source: null, date_on_page: false, page_age: null, proof: 'confirmed',
  proof_read_by: 'dazl', quote_on_page: true, signal_seen: true, claim_lacks: [], event_kind: 'expansion',
}
const contactPage = `https://${domain}/about/operations`
const enriched: CheckedLead = {
  ...published, person: 'Riley Chen', title: 'Operations Manager', person_source_url: contactPage,
  email: 'riley.chen@alderbrook.example.test', email_source_url: contactPage,
  contact_research: { reason: 'verified_work_email', pages_read: 2, team_pages_read: 1, linkedin_match: false },
}

async function onPostgres(body: (publisher: Db, reader: Db) => Promise<void>) {
  const schema = await freshSchema()
  const options = { connectionString: PG_URL!, searchPath: schema.schema, max: 1 }
  const publisher = pgDb(options), reader = pgDb(options)
  try { await runPgMigrations(publisher.pool); await body(publisher, reader) }
  finally { await Promise.all([publisher.close(), reader.close()]); await schema.drop() }
}

async function claim(db: Db, owner = tenant) {
  const now = Math.floor(Date.now() / 1000)
  const id = await createQueryJob(db, owner, { query: 'Find Ontario furniture makers opening a second showroom' }, now)
  const job = await bindPendingScan<Job>(db, id, owner, { live: true, build: null }, now)
  assert.ok(job)
  return job
}

const contacts = (db: Db, owner: string, lead: string) => db.all(`SELECT kind, value, source_url FROM lead_enrichments
  WHERE tenant_id = ? AND lead_id = ? AND connector = 'discover' ORDER BY kind`, [owner, lead])

test('[pg] #2259: streamed proof is visible before completion; replay updates the same lead and contact', { skip: pgSkip }, async () => {
  await onPostgres(async (publisher, reader) => {
    const job = await claim(publisher)
    const first = await streamDiscoveryLeadProgress(publisher, job, published)
    assert.ok(first)
    assert.equal((await readScanStatus(reader, tenant, job.id))?.status, 'running')
    assert.deepEqual((await listLeads(reader, tenant, job.id)).map(l => [l.id, l.name, l.evidence_excerpt]), [[first, '', published.evidence_quote]])
    assert.deepEqual(await contacts(reader, tenant, first), [{ kind: 'contact_research', value: 'Still researching this company', source_url: published.evidence_url }])
    for (let replay = 0; replay < 2; replay++) assert.equal(await streamDiscoveryLeadProgress(publisher, job, enriched), first)
    assert.deepEqual((await listLeads(reader, tenant, job.id)).map(l => [l.id, l.name]), [[first, 'Riley Chen']])
    assert.deepEqual(await contacts(reader, tenant, first), [
      { kind: 'contact_research', value: 'Named buyer’s work email verified', source_url: published.evidence_url },
      { kind: 'email', value: 'riley.chen@alderbrook.example.test', source_url: contactPage },
      { kind: 'person', value: 'Riley Chen, Operations Manager', source_url: contactPage },
    ])
  })
})

test('[pg] #2259: another workspace and a stale attempt cannot publish or withdraw a streamed lead', { skip: pgSkip }, async () => {
  await onPostgres(async (publisher, reader) => {
    const job = await claim(publisher)
    const first = await streamDiscoveryLeadProgress(publisher, job, published)
    assert.ok(first)
    for (const unauthorized of [{ ...job, user_id: other }, { ...job, attempts: job.attempts - 1 }]) {
      await assert.rejects(streamDiscoveryLeadProgress(publisher, unauthorized, enriched), /scan_stopped/)
      await assert.rejects(withdrawDiscoveryLead(publisher, unauthorized, published), /scan_stopped/)
    }
    assert.deepEqual((await listLeads(reader, tenant, job.id)).map(l => [l.id, l.name]), [[first, '']])
    assert.deepEqual(await listLeads(reader, other, job.id), [])
  })
})

test('[pg] #2259: a workspace exclusion withdraws only its own early lead and its contacts', { skip: pgSkip }, async () => {
  await onPostgres(async (publisher, reader) => {
    const job = await claim(publisher), neighbor = await claim(publisher, other)
    const first = await streamDiscoveryLeadProgress(publisher, job, published)
    const untouched = await streamDiscoveryLeadProgress(publisher, neighbor, published)
    assert.ok(first && untouched)
    await writeMemory(reader, tenant, { exclusions: [domain] })
    assert.equal(await streamDiscoveryLeadProgress(publisher, job, published), undefined)
    assert.deepEqual(await listLeads(reader, tenant, job.id), [])
    assert.deepEqual(await contacts(reader, tenant, first), [])
    assert.equal(await streamDiscoveryLeadProgress(publisher, neighbor, published), untouched)
    assert.deepEqual((await listLeads(reader, other, neighbor.id)).map(l => l.id), [untouched])
  })
})
