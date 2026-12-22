import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { bothEngines } from './helpers/engines.ts'
import { gatewayEnv, withEnv, world } from './helpers/search-budget-world.ts'

gatewayEnv()
const { pgDb } = await import('../lib/db/client.ts')
const { createPasswordUser } = await import('../lib/auth-db.ts')
const { bindPendingScan } = await import('../lib/scan/lifecycle-sql.ts')
const { runJob } = await import('../lib/scan/runner.ts')
const { reserveScanSpend, runWithScanSpend, scanCapConfig } = await import('../lib/scan/spend-cap.ts')
const { readScanStatus } = await import('../lib/scan/status-read-service.ts')
const { createQueryJob, listLeads } = await import('../lib/scan/store-db.ts')

type Job = import('../lib/scan/runner.ts').Job
const tenant = 'oakville-office-supplies'
const other = 'burlington-office-supplies'
const settings = { DAZL_HERMES_SEARCH: '1', DAZL_DISCOVER_LANE: '1', DAZL_BUYER_QUALIFY: '0', SITECRAWL_ENABLED: '1',
  DAZL_SCAN_SHARED_QUEUE: '0', DAZL_MODEL_ACCESS: undefined, DAZL_CHATGPT_TEST_USERS: undefined }

bothEngines('#2259: the real worker commits its proof, finishes enrichment and meters on the claimed store', async ({ db, raw, url, schema }) => {
  const reader = url ? pgDb({ connectionString: url, searchPath: schema }) : db
  const w = world({ companies: 1 })
  const mockFetch = mock.method(globalThis, 'fetch', w.fetch)
  try {
    await withEnv(settings, async () => {
      const [doc] = w.docs
      const query = 'Find offices in Oakville, Ontario'
      const id = await createQueryJob(db, tenant, { query, offer: 'Office bakery catering' })
      const neighbor = await createQueryJob(reader, other, { query, offer: 'Office bakery catering' })
      const job = await bindPendingScan<Job>(db, id, tenant, { live: true, build: null }, Math.floor(Date.now() / 1000))
      assert.ok(job)
      const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
      const run = runJob(raw ?? db, job, {
        leadEngine: null,
        fetchPage: async url => {
          const page = await w.readPage(url)
          return page ? { title: page.title, text: page.text, retrievedAt: 0 } : { fail: 'not_found' }
        },
        crawlGet: async url => {
          const page = await w.readPage(doc.url)
          if (url === doc.url) { started.resolve(); await finish.promise }
          return { status: 200, finalUrl: url, body: url.endsWith('/robots.txt') ? 'User-agent: *\nAllow: /' : `<p>${page?.text}</p>` }
        },
      })
      try {
        await Promise.race([started.promise, run.then(async result => {
          const status = await readScanStatus(reader, tenant, id)
          assert.fail(`discovery ended ${result} without rereading its proof: ${status?.status}/${status?.lead_count}/${status?.enrichment.state}`)
        })])
        const status = await readScanStatus(reader, tenant, id)
        assert.deepEqual([status?.status, status?.lead_count], ['enriching', 1])
        assert.deepEqual((await listLeads(reader, tenant, id)).map(lead => [lead.company, lead.source_url]), [[doc.title, doc.url]])
        assert.equal(await readScanStatus(reader, other, id), undefined)
        assert.deepEqual(await listLeads(reader, other, id), [])
      } finally { finish.resolve(); await run }
      assert.equal(await run, 'done')
      const final = await readScanStatus(reader, tenant, id)
      assert.deepEqual([final?.status, final?.enrichment.state, final?.lead_count], ['done', 'finished', 1])
      assert.deepEqual((await readScanStatus(reader, other, neighbor))?.status, 'pending')
      const spend = await reader.all<{ status: string; kind: string; actual_usd: number }>(`SELECT status, kind, actual_usd FROM scan_spend_calls
        WHERE user_id = ? AND scan_job_id = ? ORDER BY created_at, id`, [tenant, id])
      assert.ok(w.calls.some(call => call.kind === 'buyer_research_turn'))
      assert.equal(spend.length, w.calls.length, 'each fixture gateway call had one durable charge')
      assert.ok(spend.every(call => call.status === 'settled' && call.kind === 'llm.anthropic' && Number(call.actual_usd) === 0.003))
    })
  } finally {
    mockFetch.mock.restore()
    if (reader !== db) await reader.close()
  }
})


bothEngines('#2259: a worker storage error keeps a possibly billed search terminal', async ({ db, raw, url, schema }) => {
  const reader = url ? pgDb({ connectionString: url, searchPath: schema }) : db
  const traffic = mock.method(globalThis, 'fetch', async () => { throw new Error('an unreadable market should block dispatch') })
  try {
    await withEnv(settings, async () => {
      assert.equal(await createPasswordUser({ id: tenant, email: 'account@baker.example', name: 'Dana Ruiz',
        business_name: 'Oakville Bakery', password_hash: 'unusable', salt: 'unusable' }, db), 'created')
      await db.run('UPDATE organizations SET search_market = ? WHERE id = ?', ['{"country":"CA",', tenant])
      for (const billed of [false, true]) {
        const id = await createQueryJob(db, tenant, { query: 'Find offices in Oakville, Ontario' })
        const at = Math.floor(Date.now() / 1000)
        const job = await bindPendingScan<Job>(db, id, tenant, { live: true, build: null }, at)
        assert.ok(job)
        if (billed) await runWithScanSpend({ db, jobId: id, tenantId: tenant, attempt: job.attempts,
          cap: scanCapConfig({}), accountLimits: null }, async () => {
          const reserved = await reserveScanSpend('llm.anthropic', () => 0.125)
          assert.ok(reserved)
        })
        assert.equal(await runJob(raw ?? db, job, { leadEngine: null }), billed ? 'failed' : 'retry')
        const row = await readScanStatus(reader, tenant, id)
        assert.deepEqual([row?.status, row?.error, row?.attempts], billed ? ['failed', 'accounting_uncertain', 1] : ['pending', 'internal_error', 1])
        const spend = await reader.all('SELECT status, reserve_usd, actual_usd FROM scan_spend_calls WHERE user_id = ? AND scan_job_id = ?', [tenant, id])
        assert.deepEqual(spend, billed ? [{ status: 'reserved', reserve_usd: 0.125, actual_usd: null }] : [])
        if (billed) assert.equal(await bindPendingScan(db, id, tenant, { live: true, build: null }, at), undefined)
      }
      assert.equal(traffic.mock.callCount(), 0)
    })
  } finally { traffic.mock.restore(); if (reader !== db) await reader.close() }
})
