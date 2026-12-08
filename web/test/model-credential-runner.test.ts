// GetFoolish/dazl-qa#31, #32: the real scan runner records what the model provider said about the key it used, under
// the right owner: a free scan runs on the operator's key ('trial'), every other scan on its owner's saved key
// ('customer'). Isolated in-memory DB, synthetic data, stubbed fetch: no network, no paid call.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { resetTinyfishState } from '../lib/search/tinyfish.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { resetScanFailureReports, setScanFailureReporter } from '../lib/scan/failure-report.ts'
import { flushModelOutcomes, readModelCredential, resetModelOutcomeMemory } from '../lib/ops/model-credential.ts'

// what this process remembers about earlier calls (the success throttle) is per test
beforeEach(() => resetModelOutcomeMemory())

const master = randomBytes(32)
process.env.DAZL_MASTER_KEY = master.toString('base64')
const KEY = 'sk-ant-test-AAAA', OPERATOR = 'sk-ant-api03-OPERATORfixtureOPERATORfixture'
const QUERY = 'Find Ohio companies with 10 to 100 employees that recently posted a payroll job'
const ICP = { summary: 'Ohio SMBs hiring payroll', who: ['Controller'], industries: [], sizes: ['10-100 employees'], where: ['Ohio'], signals: ['payroll job'], exclude: [] }
const CREDIT = () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing.' } }), { status: 400 })

async function run(o: { trial: boolean; modelAnswer: (viaClient: boolean) => Response; discover?: boolean }) {
  resetTinyfishState(); resetScanFailureReports()
  const restore = setScanFailureReporter(() => {})
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  if (!o.trial) saveKey(db, 'A', 'anthropic', KEY, master)
  createQueryJob(db, 'A', { query: QUERY, icp: JSON.stringify(ICP) })
  if (o.trial) db.prepare("UPDATE scan_jobs SET funded_by = 'trial'").run()
  const job = claimKeyedJob(db)!
  assert.ok(job, 'the job was claimed')
  const calls: string[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = input instanceof Request ? input.url : String(input)
    // the vendor client (the discovery lane) marks its requests; the app's own transport does not
    const viaClient = [...new Headers(input instanceof Request ? input.headers : init?.headers).keys()].some(h => h.startsWith('x-stainless'))
    calls.push(viaClient ? `client ${u}` : u)
    if (u === 'https://api.anthropic.com/v1/messages/count_tokens') return new Response(JSON.stringify({ input_tokens: 400 }), { status: 200 })
    if (u === 'https://api.anthropic.com/v1/messages') return o.modelAnswer(viaClient)
    if (u.startsWith('https://api.search.tinyfish.ai')) return new Response(JSON.stringify({ results: [] }), { status: 200 })
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  const realFetch = globalThis.fetch
  const saved: Record<string, string | undefined> = {}
  const env = { TINYFISH_API_KEY: 'test-tinyfish-key', DAZL_ANTHROPIC_MODEL: undefined, DAZL_RUN_MAX_USD_USERS: 'A:5', DAZL_OWNER_MONTH_MAX_USD_USERS: 'A:20',
    ...(o.trial ? { DAZL_TRIAL_ANTHROPIC_KEY: OPERATOR, DAZL_TRIAL_SCAN_RESERVE_USD: '1', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '3', DAZL_TRIAL_GLOBAL_DAILY_USD: '20' } : { DAZL_TRIAL_ANTHROPIC_KEY: undefined }) }
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v }
  globalThis.fetch = fetchImpl
  try {
    await runJob(db, job, { master, fetchPage: async () => ({ text: '', title: '', retrievedAt: 1_700_000_000 }), fetchImpl, score: false, judge: null, ...(o.discover ? { discover: true } : {}) })
    const row = db.prepare('SELECT status, error FROM scan_jobs WHERE id = ?').get(job.id) as { status: string; error: string | null }
    await flushModelOutcomes()   // the record is tallied in memory and written by a timer
    return { row, calls, record: await readModelCredential(sqliteDb(db)), stored: JSON.stringify(db.prepare("SELECT k, v FROM work_queue_meta WHERE k LIKE 'model:%'").all()) }
  } finally {
    restore()
    globalThis.fetch = realFetch
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}

test("a scan on the customer's own key: a rejected key ends the scan key_rejected and is counted under 'customer' only", async () => {
  const x = await run({ trial: false, modelAnswer: () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401 }) })
  assert.deepEqual([x.row.status, x.row.error], ['failed', 'key_rejected'])
  assert.deepEqual([x.record.customer?.refused_in_a_row, x.record.customer?.class], [1, 'key_rejected'])
  assert.deepEqual([x.record.trial, x.record.platform], [null, null])
})

test("a scan on the customer's own key: an out-of-credit answer is counted under 'customer' as out_of_credit", async () => {
  const x = await run({ trial: false, modelAnswer: CREDIT })
  assert.equal(x.row.status, 'failed')
  assert.deepEqual([x.record.customer?.refused_in_a_row, x.record.customer?.class], [1, 'out_of_credit'])
  assert.equal(x.record.trial, null)
})

test("a free scan on the operator's key: an out-of-credit answer is recorded under 'trial', with no part of the key", async () => {
  const x = await run({ trial: true, modelAnswer: CREDIT })
  assert.ok(x.calls.includes('https://api.anthropic.com/v1/messages'), `the model was not called: ${x.row.status}/${x.row.error}`)
  assert.equal(x.row.status, 'failed')
  assert.deepEqual([x.record.trial?.refused_in_a_row, x.record.trial?.class], [1, 'out_of_credit'])
  assert.equal(x.record.customer, null)
  assert.ok(!/OPERATOR|sk-ant|credit|Billing/i.test(x.stored), x.stored)
})

// The discovery lane (lib/discover, on by default in production; the fenced test harness switches it off) sends through a vendor
// client. This is the path the 2026-12-08 incident took.
test("a free scan through the discovery lane: an out-of-credit answer to the vendor client is recorded under 'trial'", async () => {
  // only the vendor client's requests are refused, so the record can only come from the lane's own transport
  const x = await run({ trial: true, discover: true, modelAnswer: viaClient => viaClient ? CREDIT() : new Response(JSON.stringify({ content: [{ type: 'text', text: '{}' }], model: 'claude-sonnet-4-5', usage: { input_tokens: 3, output_tokens: 1 } }), { status: 200 }) })
  assert.ok(x.calls.includes('client https://api.anthropic.com/v1/messages'), `the discovery lane did not call the model: ${x.row.status}/${x.row.error} ${JSON.stringify(x.calls)}`)
  assert.deepEqual([x.record.trial?.refused_in_a_row, x.record.trial?.class], [1, 'out_of_credit'], `${x.row.status}/${x.row.error}`)
  assert.equal(x.record.customer, null)
  assert.ok(!/OPERATOR|sk-ant|credit|Billing/i.test(x.stored), x.stored)
})
