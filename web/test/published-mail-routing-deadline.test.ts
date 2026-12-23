import assert from 'node:assert/strict'
import { Resolver } from 'node:dns/promises'
import test from 'node:test'
import Database from 'better-sqlite3'
import { addEnrichment } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { EnrichmentTrace } from '../lib/scan/enrichment-trace.ts'
import { runPostFinishBounded } from '../lib/scan/runner.ts'
import { createJob } from '../lib/scan/store.ts'
import { ownSiteBuyerRows } from './helpers/own-site-buyer.ts'

test('#1980 a saved work address gets a routing check when another company exhausts the crawl budget', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const saved = new Map(['SITECRAWL_ENABLED', 'SIGNALS_ENRICH', 'SCAN_POST_FINISH_BUDGET_MS'].map(key => [key, process.env[key]]))
  t.after(() => { for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value } })
  Object.assign(process.env, { SITECRAWL_ENABLED: '1', SIGNALS_ENRICH: '0', SCAN_POST_FINISH_BUDGET_MS: '1000' })
  const tenant = 'workspace', id = createJob(db, tenant, { business_name: 'Seller', industry: 'IT services', location: 'Toronto' })
  db.prepare("UPDATE scan_jobs SET attempts = 1, status = 'running' WHERE id = ?").run(id)
  const host = 'brindleledger.example', contactPage = `https://${host}/team/dana-reyes`
  const insert = db.prepare(`INSERT INTO leads (id, scan_job_id, company, company_domain, source_url, signal, confidence, human_confirmed_at)
    VALUES (?, ?, ?, ?, ?, 'Expanding its sales team', ?, ?)`)
  const now = Math.floor(Date.now() / 1000)
  insert.run('first', id, 'Brindle Ledger', host, `https://${host}/careers/account-executive`, null, now)
  insert.run('second', id, 'Harbor Office Supplies', null, 'https://harboroffice.example/careers', 90, null)
  for (const row of ownSiteBuyerRows(host)) addEnrichment(db, tenant, 'first', row)
  addEnrichment(db, tenant, 'first', { connector: 'sitecrawl', kind: 'email', value: `dana.reyes@${host}`, label: null,
    source_url: contactPage, confidence: null, source_date: new Date(now * 1000).toISOString().slice(0, 10), retrieved_at: now })
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(id)
  const job = db.prepare('SELECT * FROM scan_jobs WHERE id = ?').get(id) as Parameters<typeof runPostFinishBounded>[1]
  const trace = new EnrichmentTrace()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(Resolver.prototype, 'resolveMx', async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }])
  await runPostFinishBounded(db, job, { crawlGet: async () => { t.mock.timers.tick(1000); return null }, creditEnrichment: false }, trace)
  assert.equal(trace.stages.find(stage => stage.stage === 'crawl')?.status, 'failed', 'the other contact read used the crawl budget')
  assert.deepEqual(db.prepare("SELECT lead_id, value, source_url FROM lead_enrichments WHERE tenant_id = ? AND kind = 'deliverability'").all(tenant),
    [{ lead_id: 'first', value: `@${host}|mx_found`, source_url: contactPage }])
})
