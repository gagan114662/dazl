// GetFoolish/dazl-qa#48 (launch walk 2, 2026-12-08): the provider account was out of credit and answered each search with
// an immediate HTTP 400. Both searches ended accounting_uncertain with their $0.75 reserve held: $1.50 of a $2.25 free
// allowance was counted for calls that did nothing.
// These run the real runner, the real vendor SDK and the real ledger against a canned HTTP answer. No provider is called.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { admitTrialScan, linkTrialReservation, trialAllowanceLeft, trialRefusal } from '../lib/billing/trial-budget.ts'
import { sqliteDb, sqliteTransaction } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { historyJobs } from '../lib/scan/history-jobs.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { recordTrialScanStep, trialStatus } from '../lib/scan/trial.ts'
import { resetScanFailureReports, setScanFailureReporter, type ScanFailureEvent } from '../lib/scan/failure-report.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'

const user = { id: 'b'.repeat(32), email: 'qa-fixture@example.test' }
// The walk account's limits: $0.75 a search, $2.25 for the account.
const env = {
  DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '2.25', DAZL_TRIAL_GLOBAL_DAILY_USD: '13.33',
  DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture', DAZL_TRIAL_QA_EXEMPT: '', DAZL_TRIAL_GLOBAL_DAILY_BY_DATE: 'off',
}
const REQ = 'req_011CSHoEeqs5C35K2UUqR7Fy'
// The provider's own words for an account out of credit.
const CREDIT = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'
// The credit sentence belongs to the 400 (and a billing 402); the other refusals carry their own plain message.
const refusal = (status: number, type: string, message = status === 400 || status === 402 ? CREDIT : 'The request was refused.') => () => new Response(JSON.stringify({ type: 'error', error: { type, message }, request_id: REQ }),
  { status, headers: { 'content-type': 'application/json', 'request-id': REQ } })

type Answer = () => Response | Promise<Response>
async function runTrial(answers: Answer[], discoverImpl?: Parameters<typeof runJob>[2] extends infer D ? D extends { discoverImpl?: infer F } ? F : never : never) {
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const raw = new Database(':memory:')
  const events: ScanFailureEvent[] = []
  resetScanFailureReports()
  const restore = setScanFailureReporter(e => { events.push(e) })
  try {
    migrateAllSqlite(raw)
    const db = sqliteDb(raw)
    await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'Fixture', 'Fixture', 'x', 'y')", [user.id, user.email])
    await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', 'fixture', ?)", [user.id])
    const admitted = await admitTrialScan(db, user, { env })
    assert.ok(admitted.ok, JSON.stringify(admitted))
    const id = createQueryJob(raw, user.id, { query: 'Small businesses in Bristol, UK that signed a new office lease', seller: 'Office removals and relocation for small businesses' }) as string
    await linkTrialReservation(db, user.id, admitted.reservation, id)
    await db.run("UPDATE scan_jobs SET funded_by = 'trial' WHERE id = ?", [id])
    sqliteTransaction(raw, t => recordTrialScanStep(t, user.id, id, '203.0.113.9', Math.floor(Date.now() / 1000), env))
    const job = claimKeyedJob(raw, id)
    assert.ok(job)
    let sent = 0
    const fetchImpl: typeof fetch = async () => { const a = answers[Math.min(sent, answers.length - 1)]; sent++; return a() }
    const result = await runJob(raw, job, { master: randomBytes(32), discover: true, fetchImpl, enrichImpl: null, ...(discoverImpl ? { discoverImpl } : {}) })
    const read = async () => {
      const state = await db.get<{ status: string; error: string; run: number; cap: number; attempts: number }>(
        'SELECT status, error, attempts, spend_reserved_usd AS run, spend_cap_reserved_usd AS cap FROM scan_jobs WHERE id = ?', [id])
      const history = (await historyJobs(db, user.id)).find(row => row.id === id)!
      return {
        state, calls: await db.all<{ status: string; reserve_usd: number; actual_usd: number | null }>('SELECT status, reserve_usd, actual_usd FROM scan_spend_calls WHERE scan_job_id = ? ORDER BY created_at, id', [id]),
        allowance: (await trialAllowanceLeft(db, user.id, { env }))?.left_usd,
        free_used: trialStatus(raw, user.id, '203.0.113.9', new Date(), env as never).used,
        refusal: await trialRefusal(db, user, { env }),
        pools: (await db.all<{ reserved_usd: number }>('SELECT reserved_usd FROM tenant_spend_pools WHERE tenant_id = ?', [user.id])).map(r => r.reserved_usd),
        outcome: scanOutcome(history as never),
        history_cost: 'spend_usd' in history ? history.spend_usd : null,
      }
    }
    return { result, sent, events, first: await read(), again: await read() }
  } finally {
    restore()
    raw.close()
    for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

const INTERNAL = /counted as billed|Actual model cost was not recorded|limit binds|paid step|reserved for it|accounting|provider/i

for (const [status, type] of [[400, 'invalid_request_error'], [402, 'billing_error'], [404, 'not_found_error'], [413, 'request_too_large'], [422, 'invalid_request_error']] as const) {
  test(`#48 a search the provider refused with ${status} ${type} uses nothing: reserve released, allowance and free search given back`, async () => {
    const r = await runTrial([refusal(status, type)])
    assert.equal(r.result, 'failed')
    assert.equal(r.sent, 1, 'one request, never sent again')
    const s = r.first
    assert.deepEqual(s.state, { status: 'failed', error: 'provider_rejected', attempts: 1, run: 0, cap: 0 }, 'not held as billed')
    assert.deepEqual(s.calls, [{ status: 'settled', reserve_usd: 0.75, actual_usd: 0 }], 'the ledger row settles at $0, not left reserved')
    assert.equal(s.allowance, 2.25, 'the whole allowance is still there')
    assert.equal(s.free_used, 0, 'the free search is given back')
    assert.equal(s.refusal, null, 'the next search is admitted')
    assert.ok(s.pools.every(v => v === 0), `nothing stays on the day or month windows: ${JSON.stringify(s.pools)}`)
    assert.equal(s.history_cost, 0)
    // what the customer reads
    // review item 4: our account out of credit reads as service trouble (try again later); a request the provider will never
    // accept (not found, too large, malformed) says to change the description, never "try again in a few minutes"
    const credit = status === 400 || status === 402
    assert.equal(s.outcome.detail, credit ? 'The search service is temporarily unavailable. Nothing was used from your allowance. Try again in a few minutes.'
      : 'We could not run this search as written. Nothing was used from your allowance. Shorten or change the description and try again.')
    assert.equal(s.outcome.next?.text, credit ? 'Try again' : 'Change the search')
    assert.ok(!INTERNAL.test(`${s.outcome.label} ${s.outcome.detail}`), `${s.outcome.label} | ${s.outcome.detail}`)
    // what the log carries: the status and the error type, with the scan's id; never the provider's message
    assert.deepEqual(r.events, [{ code: 'provider_rejected', job: r.events[0].job, attempt: 1, provider_error: 'rejected', provider_status: status, provider_error_type: type }])
    assert.ok(!JSON.stringify(r.events).includes('credit'))
    // reading it again changes nothing
    assert.deepEqual(r.again, r.first)
  })
}

test('#48 control: a 500 answer stays uncertain and keeps the reserve', async () => {
  const r = await runTrial([refusal(500, 'api_error', 'Internal server error')])
  assert.deepEqual(r.first.state, { status: 'failed', error: 'accounting_uncertain', attempts: 1, run: 0.75, cap: 0.75 })
  assert.deepEqual(r.first.calls, [{ status: 'reserved', reserve_usd: 0.75, actual_usd: null }])
  assert.equal(r.first.allowance, 2.25) // owner rule 2026-12-12: a failed search is never charged to the account's allowance (test/failed-search-not-charged.test.ts); the job keeps its own reserve record
  assert.deepEqual(r.events.map(e => [e.code, e.provider_status, e.provider_error_type]), [['accounting_uncertain', 500, 'api_error']])
})

test('#48 control: a connection that drops after the request left stays uncertain', async () => {
  const r = await runTrial([() => { throw new Error('socket hang up') }])
  assert.deepEqual(r.first.state, { status: 'failed', error: 'accounting_uncertain', attempts: 1, run: 0.75, cap: 0.75 })
  assert.equal(r.first.allowance, 2.25) // owner rule 2026-12-12: a failed search is never charged to the account's allowance (test/failed-search-not-charged.test.ts); the job keeps its own reserve record
  assert.deepEqual(r.events.map(e => [e.code, e.provider_status ?? null, e.provider_error_type ?? null]), [['accounting_uncertain', null, null]])
})

test('#48 control: a 400 from something that is not the provider (no envelope, no request id) stays uncertain', async () => {
  const r = await runTrial([() => new Response('<html>400 Bad Request</html>', { status: 400 })])
  assert.equal(r.first.state?.error, 'accounting_uncertain')
  assert.equal(r.first.allowance, 2.25) // owner rule 2026-12-12: a failed search is never charged to the account's allowance (test/failed-search-not-charged.test.ts); the job keeps its own reserve record
})

test('#48 control: an error after the stream opened stays uncertain', async () => {
  const sse = `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'x' }, request_id: REQ })}\n\n`
  const r = await runTrial([() => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream', 'request-id': REQ } })])
  assert.equal(r.first.state?.error, 'accounting_uncertain')
  assert.deepEqual(r.first.calls, [{ status: 'reserved', reserve_usd: 0.75, actual_usd: null }])
})

test('#48 control: a refusal AFTER an earlier request of the same search was answered stays uncertain (that one may have been billed)', async () => {
  const ok: Answer = () => new Response('{}', { status: 200 })
  const r = await runTrial([ok, refusal(400, 'invalid_request_error')], async (_input, deps) => {
    await deps.fetch!('https://api.anthropic.com/v1/messages', { method: 'POST' })
    const res = await deps.fetch!('https://api.anthropic.com/v1/messages', { method: 'POST' })
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    throw Anthropic.APIError.generate(res.status, await res.json(), 'x', res.headers)
  })
  assert.equal(r.sent, 2)
  assert.equal(r.first.state?.error, 'accounting_uncertain')
  assert.deepEqual(r.first.calls, [{ status: 'reserved', reserve_usd: 0.75, actual_usd: null }])
})

// A workspace on its own key (no free trial, no spend guard): the plain scan hold takes the same rule.
test('#48 a search on the workspace\'s own key that the provider refused settles at $0 and ends provider_rejected; a 500 keeps its hold', async () => {
  const { saveKey } = await import('../lib/llm/key-store.ts')
  for (const [answer, error, spend] of [[refusal(400, 'invalid_request_error'), 'provider_rejected', [0]], [refusal(500, 'api_error', 'x'), 'accounting_uncertain', [null]]] as const) {
    const master = randomBytes(32)
    process.env.DAZL_MASTER_KEY = master.toString('base64')
    const raw = new Database(':memory:')
    try {
      migrateAllSqlite(raw)
      saveKey(raw, 'T', 'anthropic', 'sk-ant-test', master)
      const id = createQueryJob(raw, 'T', { query: 'Dental clinics in a city opening a new location', seller: 'Clinic fit-out contractor' }) as string
      const job = claimKeyedJob(raw, id)!
      assert.equal(await runJob(raw, job, { master, discover: true, enrichImpl: null, fetchImpl: (async () => answer()) as typeof fetch }), 'failed')
      assert.equal((raw.prepare('SELECT error FROM scan_jobs WHERE id = ?').get(id) as { error: string }).error, error)
      assert.deepEqual((raw.prepare('SELECT actual_usd FROM scan_spend_calls WHERE scan_job_id = ?').all(id) as { actual_usd: number | null }[]).map(s => s.actual_usd), spend)
      // review item 4: on the workspace's own key the words name the key and where to change it, in the search page's status and in the list
      const db = sqliteDb(raw), shown = (await readScanStatus(db, 'T', id))?.outcome as { detail?: string; next: { href: string } | null; refusal?: string }
      const listed = scanOutcome((await historyJobs(db, 'T')).find(row => row.id === id) as never)
      if (error === 'provider_rejected') {
        assert.equal(shown.detail, 'The AI account connected to this workspace is out of credit, so this search did not run. Add credit to that account or change it in Settings, then search again.')
        assert.deepEqual([shown.next?.href, shown.refusal, listed.detail], ['/app/settings', 'own_key', shown.detail])
      } else assert.equal(shown.refusal, undefined)
    } finally { raw.close(); delete process.env.DAZL_MASTER_KEY }
  }
})
