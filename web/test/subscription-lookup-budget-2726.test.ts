import assert from 'node:assert/strict'
import { bothEngines as test } from './helpers/engines.ts'
import { CONTRACT, GATEWAY } from './helpers/search-budget-world.ts'
import { anthropicModel } from '../lib/llm/provider.ts'
import { scanModelProviders, subscriptionProvider } from '../lib/llm/subscription-provider.ts'
import { accountLimits } from '../lib/llm/spend-pool.ts'
import { clayWorkEmails } from '../lib/people/clay.ts'
import { runWithScanSpend, scanCapConfig, scanSpendCalls, scanSpendRow } from '../lib/scan/spend-cap.ts'
import { type Db } from '../lib/db/client.ts'

const query = 'Dental clinics in Oakville'
const tenantId = 'lookup-budget'
const waiting = 22
// #2726 records $1.30 of model use and 22 eligible people. Recreate the reported aggregate at Sonnet's list price,
// rather than copy any search output or claim these were the individual provider receipts.
const usage = { input_tokens: 5_000, output_tokens: 2_333 }
const completions = 26
const answer = 'Dental practices in Oakville'
Object.assign(process.env, { HERMES_GATEWAY_URL: GATEWAY, DAZL_HERMES_GATEWAY_TOKEN: 'offline', DAZL_HERMES_SEARCH: '1' })

async function scan(db: Db, jobId: string) {
  await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,?,'Dental','Oakville','running',1)", [jobId, tenantId, query])
  return { db, jobId, tenantId, attempt: 1, cap: scanCapConfig({}), accountLimits: accountLimits(tenantId, {}) }
}

for (const [mode, expected] of [['subscription', 13], ['api_key', 8]] as const) {
  test(`#2726: the search budget admits ${expected} of ${waiting} lookups in ${mode} mode`, async ({ db }) => {
    process.env.DAZL_MODEL_ACCESS = mode
    const jobId = `budget-${mode}`
    const ctx = await scan(db, jobId)
    const api = anthropicModel(CONTRACT.model)
    const model = scanModelProviders({ anthropic: api }, { injected: false, subscriptionSearch: true }).providers.anthropic
    let modelCalls = 0, modelHolds = 0
    const modelFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.pathname === '/health') return Response.json(CONTRACT)
      assert.equal(url.host, mode === 'subscription' ? new URL(GATEWAY).host : 'api.anthropic.com')
      assert.equal(init?.method, 'POST')
      modelCalls++
      modelHolds += (await scanSpendCalls(db, jobId, tenantId)).filter(r => r.kind === 'llm.anthropic' && r.status === 'reserved' && r.reserve_usd > 0).length
      return Response.json({ response: answer, content: [{ type: 'text', text: answer }], model: CONTRACT.model, usage })
    }
    let asked: { id: string }[] = []
    const clayFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      assert.equal(url.host, 'api.clay.com')
      if (init?.method === 'POST') {
        asked = JSON.parse(String(init.body)).items
        return Response.json({ routine_run_id: jobId }, { status: 202 })
      }
      return Response.json({ status: 'complete', data: asked.map(({ id }) => ({ id, status: 'complete', result: {} })) })
    }
    const people = Array.from({ length: waiting }, (_, i) => ({ name: `Redacted ${i + 1}`, company: `Redacted ${i + 1}`, domain: `redacted-${i + 1}.example` }))
    const result = await runWithScanSpend(ctx, async () => {
      for (let i = 0; i < completions; i++) assert.equal(await model.complete!('offline', query, modelFetch, CONTRACT.max_tokens), answer)
      return clayWorkEmails(people, 'offline', { fetchImpl: clayFetch })
    })
    const rows = await scanSpendCalls(db, jobId, tenantId)
    const dollars = (n: number) => n.toFixed(2)
    assert.equal(modelCalls, completions)
    assert.equal(modelHolds, modelCalls, 'each dispatch has a durable worst-case hold')
    assert.deepEqual([result.sent, asked.length, result.stopped], [expected, expected, 'spend_refused'])
    const modelCharge = mode === 'subscription' ? '0.00' : '1.30'
    const totalCharge = mode === 'subscription' ? '3.25' : '3.30'
    assert.equal(dollars(rows.filter(r => r.kind === 'llm.anthropic').reduce((sum, r) => sum + (r.actual_usd ?? 0), 0)), modelCharge)
    assert.equal(dollars((await scanSpendRow(db, jobId, tenantId))!.spend_cap_reserved_usd), totalCharge)
    const windows = await db.all<{ reserved_usd: number; reported_usd: number }>('SELECT reserved_usd, reported_usd FROM tenant_spend_pools WHERE tenant_id = ?', [tenantId])
    assert.deepEqual(windows.map(row => [dollars(row.reserved_usd), dollars(row.reported_usd)]), [[totalCharge, modelCharge], [totalCharge, modelCharge]])
  })
}

test('#2726: a refused subscription reply keeps the reservation despite known token usage', async ({ db }) => {
  process.env.DAZL_MODEL_ACCESS = 'subscription'
  const jobId = 'refused'
  const ctx = await scan(db, jobId)
  const fetchImpl: typeof fetch = async input => new URL(String(input)).pathname === '/health' ? Response.json(CONTRACT) :
    Response.json({ response: answer, stop_reason: 'refusal', model: CONTRACT.model, usage })
  const result = await runWithScanSpend(ctx, () => subscriptionProvider.completeDetailed!('offline', query, fetchImpl, CONTRACT.max_tokens))
  assert.equal(result.stop, 'refusal')
  const calls = await scanSpendCalls(db, jobId, tenantId)
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.deepEqual([call.status, call.actual_usd], ['kept', null])
  assert.ok(call.reserve_usd > 0)
  assert.equal((await scanSpendRow(db, jobId, tenantId))?.spend_cap_reserved_usd, call.reserve_usd)
})
