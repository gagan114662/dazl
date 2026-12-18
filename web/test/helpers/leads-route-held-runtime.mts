// Route-runtime proof for #377 surfacing on GET /api/leads (real handler, stubbed session, no network).
// This file covers the PRE-integration fallback: until the read layer returns event_date_proof,
// stored intent stays held at 0, labelled 'unconfirmed', with the stored grade preserved for
// inspection. The proof-surfacing case lands with the integration package (it needs A's columns).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { beginEnrichment, endEnrichment } from '../../lib/scan/enrichment.ts'
import { migrateScan, createJob } from '../../lib/scan/store.ts'
import { migrateSourceReview } from '../../lib/scan/source-review.ts'
import { migrateWatch } from '../../lib/watch.ts'
import { migrateKeys } from '../../lib/llm/key-store.ts'
import { migratePlans } from '../../lib/plans.ts'
import { migrateConnectors } from '../../lib/connectors/store.ts'
import { migrateAdvanced } from '../../lib/advanced/index.ts'
import { migrateBilling } from '../../lib/billing/stripe.ts'
import { migrateOutreach } from '../../lib/outreach/store.ts'
import { migrateAutopilot } from '../../lib/outreach/autopilot.ts'
import { migrateLedger } from '../../lib/outreach/ledger.ts'
import { migrateReplies } from '../../lib/outreach/replies.ts'
import { migrateThreadReplies } from '../../lib/replies/threads.ts'
import { migrateSequences } from '../../lib/outreach/sequences.ts'
import { migrateTrial } from '../../lib/scan/trial.ts'
import { migrateCompetitors } from '../../lib/signals/competitor-reddit.ts'
import { migrateEvents } from '../../lib/events/store.ts'
import { migrateWarm } from '../../lib/warm/connections.ts'
import { migrateSeo } from '../../lib/seo/audit.ts'
import { migrateMonitors } from '../../lib/monitors.ts'
import { migrateCsv } from '../../lib/scan/csv-import.ts'
import { migrateCommenterImport } from '../../lib/scan/commenter-import.ts'
import { migrateMemory } from '../../lib/memory.ts'
import { migrateReopen } from '../../lib/outreach/reopen.ts'
import { markCompanyFirstBudget } from '../../lib/company-first/product-discovery.ts'
import { GET as leadsGET } from '../../app/api/leads/route.ts'

globalThis.fetch = (async () => { throw new Error('Unexpected network call') }) as typeof fetch

test('GET /api/leads (company-first): held candidates are listed read-only with their hold reason, and stay out of leads', async () => {
  const db = new Database(':memory:')
  for (const m of [migrateScan, migrateSourceReview, migrateWatch, migrateKeys, migratePlans, migrateConnectors, migrateAdvanced, migrateBilling, migrateOutreach, migrateAutopilot, migrateLedger, migrateReplies, migrateThreadReplies, migrateSequences, migrateTrial, migrateCompetitors, migrateEvents, migrateWarm, migrateSeo, migrateMonitors, migrateCsv, migrateCommenterImport, migrateMemory, migrateReopen]) m(db)
  setScanDb(db)
  setUser({ id: 'A', business_name: 'Acme' })
  const job = createJob(db, 'A', { business_name: 'Synthetic A', industry: 'test', location: 'test' })
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(job)
  const lead = randomBytes(12).toString('hex')
  db.prepare("INSERT INTO leads(id,scan_job_id,company,name,contact,signal,source_url,evidence_excerpt,confidence,score,review_reason) VALUES(?,?,'Held Co','Pat','pat@held.test','Hiring an SDR','https://held.example/a','Held Co is hiring an SDR.',80,70,'no_sales_hiring_evidence')").run(lead, job)
  db.prepare("UPDATE scan_jobs SET status='done',enrich_finished_at=1,candidates=1,verified=0,needs_review=1,dropped=0,run_budget=? WHERE id=?").run(markCompanyFirstBudget(null), job)
  const res = await leadsGET(new NextRequest(`http://localhost/api/leads?job_id=${job}`))
  assert.equal(res.status, 200)
  const body = await res.json() as { leads: { id: string }[]; held: Record<string, unknown>[] }
  assert.ok(!body.leads.some(l => l.id === lead), 'a held candidate is never a lead')
  assert.deepEqual(body.held, [{ id: lead, company: 'Held Co', source_url: 'https://held.example/a', signal: 'Hiring an SDR', event_date: null, hold_reason: 'no_sales_hiring_evidence' }])
  assert.ok(!JSON.stringify(body.held).includes('pat@held.test'), 'no contact is exposed')
})

test('GET /api/leads (company-first): a verified candidate the final checks hold is listed with the check that holds it, not a generic label', async () => {
  const db = new Database(':memory:')
  for (const m of [migrateScan, migrateSourceReview, migrateWatch, migrateKeys, migratePlans, migrateConnectors, migrateAdvanced, migrateBilling, migrateOutreach, migrateAutopilot, migrateLedger, migrateReplies, migrateThreadReplies, migrateSequences, migrateTrial, migrateCompetitors, migrateEvents, migrateWarm, migrateSeo, migrateMonitors, migrateCsv, migrateCommenterImport, migrateMemory, migrateReopen]) m(db)
  setScanDb(db)
  setUser({ id: 'A', business_name: 'Acme' })
  const job = createJob(db, 'A', { business_name: 'Synthetic A', industry: 'test', location: 'test' })
  db.prepare("UPDATE scan_jobs SET status='running', icp=? WHERE id=?").run(JSON.stringify({ window_days: 45 }), job)
  const day = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10)
  db.prepare("INSERT INTO leads(id,scan_job_id,company,name,signal,source_url,evidence_excerpt,confidence,score,review_reason,company_domain,event_date,event_date_proof,date_status) VALUES('a1b2c3d4e5f6a1b2c3d4e5f6',?,'Board Co','','Hiring an SDR','https://job-boards.greenhouse.io/boardco/jobs/1','Board Co is hiring an SDR.',80,70,NULL,'boardco.test',?,'ats_structured','verified')").run(job, day)
  db.prepare("UPDATE scan_jobs SET status='done',enrich_finished_at=1,candidates=1,verified=1,needs_review=0,dropped=0,run_budget=? WHERE id=?").run(markCompanyFirstBudget(null), job)
  const res = await leadsGET(new NextRequest(`http://localhost/api/leads?job_id=${job}`))
  const body = await res.json() as { held: { hold_reason: string }[] }
  assert.equal(body.held.length, 1)
  assert.notEqual(body.held[0].hold_reason, 'held_by_final_checks')
  // this synthetic candidate has an unconfirmed domain and no buyer: one of those named checks, never the generic label
  assert.ok(['company_domain_unconfirmed', 'no_named_buyer_with_contact_route', 'timing_proof_not_recorded'].includes(body.held[0].hold_reason), body.held[0].hold_reason)
})

test('#2251 Leads API only returns current, attributable company numbers to the owning workspace', async () => {
  const { migrateAllSqlite } = await import('../../lib/db/sqlite-migrations.ts')
  const { addEnrichment } = await import('../../lib/connectors/store.ts')
  const db = new Database(':memory:')
  try {
    migrateAllSqlite(db)
    setScanDb(db)
    setUser({ id: 'A', business_name: 'Acme' })
    const job = createJob(db, 'A', { business_name: 'Acme', industry: 'test', location: 'test' })
    db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(job)
    const lead = randomBytes(12).toString('hex')
    db.prepare("INSERT INTO leads(id,scan_job_id,company,company_domain,signal,source_url,evidence_excerpt,confidence,score) VALUES(?,?,'Studio','studio.example','Hiring','https://studio.example/jobs','Studio is hiring.',80,70)").run(lead, job)
    const fact = (kind: string, value: string, url: string) => addEnrichment(db, 'A', lead, {
      connector: 'sitecrawl', kind, value, label: null, confidence: null, source_url: url,
      source_date: '2026-12-17', retrieved_at: 1,
    })
    const get = () => leadsGET(new NextRequest(`http://localhost/api/leads?job_id=${job}`))
    const facts = async () => {
      const res = await get()
      assert.equal(res.status, 200)
      return (await res.json()).leads[0].enrichments as { kind: string; value: string; source_url: string }[]
    }
    db.prepare("UPDATE scan_jobs SET status='done' WHERE id=?").run(job)
    beginEnrichment(db, job, 0)
    const partial = await (await get()).json()
    assert.equal(partial.status, 'enriching', 'the next contact update is still pending')
    assert.equal(partial.leads[0].id, lead)
    assert.deepEqual(partial.leads[0].enrichments, [])
    fact('company_phone', '+1 512 555 0101', 'https://studio.example/contact')
    fact('company_phone', '+1 512 555 0102', 'https://studio.example/contact?token=private')
    fact('company_phone', '+1 512 555 0103', 'https://other.example/contact')
    assert.deepEqual(await facts(), [], 'no matching domain check')
    fact('domain_check', 'studio.example|identity_checked', 'https://studio.example/')
    endEnrichment(db, job, 0)
    const complete = await (await get()).json()
    assert.equal(complete.status, 'done')
    assert.equal(complete.leads[0].id, partial.leads[0].id)
    assert.ok(complete.leads[0].enrichments.some((row: { value: string }) => row.value === '+1 512 555 0101'))
    const visible = await facts()
    assert.deepEqual(visible.filter(f => f.kind === 'company_phone').map(f => f.value), ['+1 512 555 0101'])
    assert.ok(!JSON.stringify(visible).includes('private'))
    db.prepare("UPDATE leads SET company_domain='other.example' WHERE id=?").run(lead)
    assert.ok(!(await facts()).some(f => f.kind === 'company_phone'))
    db.prepare("UPDATE leads SET company_domain='studio.example', quarantined_at=1 WHERE id=?").run(lead)
    assert.ok(!(await facts()).some(f => f.kind === 'company_phone'))
    db.prepare("UPDATE leads SET quarantined_at=NULL WHERE id=?").run(lead)
    db.prepare("INSERT INTO phone_suppressions (tenant_id, phone, reason) VALUES ('B', '15125550101', 'unsubscribe')").run()
    assert.ok(!(await facts()).some(f => f.kind === 'company_phone'))
    setUser({ id: 'B', business_name: 'Other' })
    assert.equal((await get()).status, 404)
  } finally { db.close() }
})
