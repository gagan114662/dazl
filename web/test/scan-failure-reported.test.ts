// A scan that ends 'failed' for a fault (provider rate limited, key rejected, timeout, accounting uncertain, ...)
// reports ONE event through the error reporter (lib/scan/failure-report.ts, called from the runner's finish()).
// An expected ending (nothing found, a spending stop, no key, a refusal before anything ran) reports nothing.
// The event carries the failure code, the job id, the attempt number and the provider error class, nothing else.
// Isolated in-memory DB, synthetic data, stubbed fetch: no network, no paid call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import { migrateScan, createQueryJob } from '../lib/scan/store.ts'
import { migratePlans } from '../lib/plans.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateEvents } from '../lib/events/store.ts'
import { resetTinyfishState } from '../lib/search/tinyfish.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { setErrorSinks, type ErrorRecord } from '../lib/ops/errors.ts'
import { EXPECTED_SCAN_ENDINGS, FAULT_SCAN_ENDINGS, providerErrorClass, reportScanFailure, resetScanFailureReports, scanFailureReports, setScanFailureReporter, type ScanFailureEvent } from '../lib/scan/failure-report.ts'
import { ProviderError } from '../lib/llm/provider.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'

const master = randomBytes(32)
process.env.DAZL_MASTER_KEY = master.toString('base64')
const KEY = 'sk-ant-test-AAAA'
const QUERY = 'Find Ohio companies with 10 to 100 employees that recently posted a payroll job for jane@customer.example'
const ICP = { summary: 'Ohio SMBs hiring payroll', who: ['Controller'], industries: [], sizes: ['10-100 employees'], where: ['Ohio'], signals: ['payroll job'], exclude: [] }
const OWNER = { DAZL_RUN_MAX_USD_USERS: 'A:5', DAZL_OWNER_MONTH_MAX_USD_USERS: 'A:20' }
const JOB = 'ab12'.repeat(6)   // a scan job id: 24 lowercase hex

// a stub reporter in place of the real one; returns what it received
function stub(impl?: (e: ScanFailureEvent) => void) {
  const seen: ScanFailureEvent[] = []
  resetScanFailureReports()
  const restore = setScanFailureReporter(e => { seen.push(e); impl?.(e) })
  return { seen, restore }
}
const ALLOWED = ['attempt', 'code', 'job', 'provider_error']

// The real runner over a stubbed fetch: the model answers with `modelAnswer`; `key: false` saves no key.
async function run(o: { modelAnswer?: () => Response; key?: boolean }) {
  resetTinyfishState()
  const db = new Database(':memory:')
  migrateScan(db); migrateKeys(db); migratePlans(db); migrateConnectors(db); migrateEvents(db)
  if (o.key !== false) saveKey(db, 'A', 'anthropic', KEY, master)
  createQueryJob(db, 'A', { query: QUERY, icp: JSON.stringify(ICP) })
  const job = o.key === false
    ? (() => { const j = db.prepare('SELECT * FROM scan_jobs LIMIT 1').get() as { id: string }; db.prepare("UPDATE scan_jobs SET status = 'running', attempts = 1, claimed_at = ? WHERE id = ?").run(Math.floor(Date.now() / 1000), j.id); return db.prepare('SELECT * FROM scan_jobs WHERE id = ?').get(j.id) as NonNullable<ReturnType<typeof claimKeyedJob>> })()
    : claimKeyedJob(db)!
  const fetchImpl = (async (input: string | URL) => {
    const u = String(input)
    if (u === 'https://api.anthropic.com/v1/messages/count_tokens') return new Response(JSON.stringify({ input_tokens: 400 }), { status: 200 })
    if (u === 'https://api.anthropic.com/v1/messages') return o.modelAnswer!()
    if (u.startsWith('https://api.search.tinyfish.ai')) return new Response(JSON.stringify({ results: [] }), { status: 200 })
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  const realFetch = globalThis.fetch
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries({ TINYFISH_API_KEY: 'test-tinyfish-key', DAZL_ANTHROPIC_MODEL: undefined, ...OWNER })) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v }
  globalThis.fetch = fetchImpl
  try {
    const r = await runJob(db, job, { master, fetchPage: async () => ({ text: '', title: '', retrievedAt: 1_700_000_000 }), fetchImpl, score: false, judge: null })
    const row = db.prepare('SELECT id, attempts, status, error FROM scan_jobs WHERE id = ?').get(job.id) as { id: string; attempts: number; status: string; error: string | null }
    return { r, row }
  } finally {
    globalThis.fetch = realFetch
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}

// ---- through the real runner ----

const faults: [string, () => Response, string, string][] = [
  ['the provider answers 429', () => new Response('{}', { status: 429 }), 'provider_rate_limited', 'rate_limited'],
  ['the provider answers 400', () => new Response('{}', { status: 400 }), 'provider_rejected', 'rejected'],
  ['the provider answers 503 (may have been processed)', () => new Response('{}', { status: 503 }), 'accounting_uncertain', 'uncertain'],
  ['the connection drops after send', () => { throw new TypeError('socket hang up') }, 'accounting_uncertain', 'uncertain'],
]
for (const [name, modelAnswer, code, cls] of faults) {
  test(`runner: ${name} -> the scan ends failed/${code} and reports once, with only the allowed fields`, async () => {
    const s = stub()
    try {
      const x = await run({ modelAnswer })
      assert.deepEqual([x.r, x.row.status, x.row.error], ['failed', 'failed', code])
      assert.equal(s.seen.length, 1, JSON.stringify(s.seen))
      assert.deepEqual(Object.keys(s.seen[0]!).sort(), ALLOWED)
      assert.deepEqual(s.seen[0], { code, job: x.row.id, attempt: x.row.attempts, provider_error: cls })
      // nothing of the request: not the query, not the email in it, not the key
      assert.ok(!/Ohio|payroll|jane@|customer\.example|sk-ant/.test(JSON.stringify(s.seen)), JSON.stringify(s.seen))
    } finally { s.restore() }
  })
}

test('runner: the provider rejects the key (401) -> failed/key_rejected reports once, class auth', async () => {
  const s = stub()
  try {
    const x = await run({ modelAnswer: () => new Response('{}', { status: 401 }) })
    assert.deepEqual([x.row.status, x.row.error], ['failed', 'key_rejected'])
    assert.deepEqual(s.seen, [{ code: 'key_rejected', job: x.row.id, attempt: x.row.attempts, provider_error: 'auth', provider_status: 401 }])   // GetFoolish/dazl-qa#48: the status the provider answered with is logged
  } finally { s.restore() }
})

test('runner: a scan with no key saved is refused before anything runs -> failed, and reports nothing', async () => {
  const s = stub()
  try {
    const x = await run({ key: false })
    assert.equal(x.row.status, 'failed')
    assert.ok(EXPECTED_SCAN_ENDINGS.has(x.row.error!), `an expected ending: ${x.row.error}`)
    assert.deepEqual(s.seen, [])
  } finally { s.restore() }
})

test('runner: a reporter that throws does not change the scan\'s result', async () => {
  const base = stub()
  let plain: Awaited<ReturnType<typeof run>>
  try { plain = await run({ modelAnswer: () => new Response('{}', { status: 429 }) }) } finally { base.restore() }
  const s = stub(() => { throw new Error('reporter down') })
  try {
    const x = await run({ modelAnswer: () => new Response('{}', { status: 429 }) })
    assert.equal(s.seen.length, 1, 'the reporter was called')
    assert.deepEqual([x.r, x.row.status, x.row.error], [plain.r, plain.row.status, plain.row.error])
    assert.deepEqual([x.r, x.row.status, x.row.error], ['failed', 'failed', 'provider_rate_limited'])
  } finally { s.restore() }
})

// ---- every terminal state, at the reporting function ----

test('every fault ending reports once, with only the allowed fields', () => {
  assert.ok(FAULT_SCAN_ENDINGS.size >= 15)
  for (const code of FAULT_SCAN_ENDINGS) {
    const s = stub()
    try {
      assert.equal(reportScanFailure({ id: JOB, attempts: 2 }, code, null), true, code)
      assert.equal(s.seen.length, 1, code)
      assert.deepEqual(Object.keys(s.seen[0]!).sort(), ALLOWED)
      assert.deepEqual([s.seen[0]!.code, s.seen[0]!.job, s.seen[0]!.attempt], [code, JOB, 2])
    } finally { s.restore() }
  }
  // the ones the issue names
  for (const code of ['provider_rate_limited', 'key_rejected', 'scan_timeout', 'accounting_uncertain', 'accounting_failed', 'provider_rejected', 'source_error', 'research_interrupted']) assert.ok(FAULT_SCAN_ENDINGS.has(code), code)
})

test('every expected ending reports nothing', () => {
  for (const code of ['no_candidates', 'no_discovery', 'budget_stopped', 'cancelled', 'no_api_key', 'claude_key_required', 'trial_unavailable', 'discovery_disabled', 'invalid_target_review']) assert.ok(EXPECTED_SCAN_ENDINGS.has(code), code)
  for (const code of EXPECTED_SCAN_ENDINGS) {
    assert.ok(!FAULT_SCAN_ENDINGS.has(code), `${code} is in one list only`)
    const s = stub()
    try { assert.equal(reportScanFailure({ id: JOB, attempts: 1 }, code, null), false, code); assert.deepEqual(s.seen, []) } finally { s.restore() }
  }
})

test('a failure text that is not a known code reports as "unlisted": the text itself is never sent', () => {
  const s = stub()
  try {
    reportScanFailure({ id: JOB, attempts: 3 }, 'upstream said: quota for jane@customer.example exceeded on Acme Roofing', new ProviderError('retry', 'upstream said: quota for jane@customer.example exceeded', 'none', 500))
    assert.deepEqual(s.seen, [{ code: 'unlisted', job: JOB, attempt: 3, provider_error: 'not_charged', provider_status: 500 }])   // #48: the status is a number; the text is still never sent
  } finally { s.restore() }
})

test('the same job and attempt reports at most once; a retried attempt reports separately', () => {
  const s = stub()
  try {
    assert.equal(reportScanFailure({ id: JOB, attempts: 1 }, 'provider_rate_limited', null), true)
    assert.equal(reportScanFailure({ id: JOB, attempts: 1 }, 'provider_rate_limited', null), false)
    assert.equal(reportScanFailure({ id: JOB, attempts: 1 }, 'accounting_uncertain', null), false, 'same attempt, another code: still once')
    assert.equal(reportScanFailure({ id: JOB, attempts: 2 }, 'provider_rate_limited', null), true)
    assert.equal(reportScanFailure({ id: 'cd34'.repeat(6), attempts: 1 }, 'provider_rate_limited', null), true)
    assert.deepEqual(s.seen.map(e => `${e.job.slice(0, 4)}:${e.attempt}`), ['ab12:1', 'ab12:2', 'cd34:1'])
    assert.equal(scanFailureReports(), 3)
  } finally { s.restore() }
})

test('a throwing reporter never throws into the caller', () => {
  const s = stub(() => { throw new Error('reporter down') })
  try { assert.doesNotThrow(() => reportScanFailure({ id: JOB, attempts: 1 }, 'scan_timeout', null)) } finally { s.restore() }
})

test('provider error class: a fixed word from the error that ended the scan, else from the code', () => {
  assert.equal(providerErrorClass('key_rejected', new ProviderError('auth', 'bad key sk-ant-secret', 'rejected', 401)), 'auth')
  assert.equal(providerErrorClass('provider_rate_limited', new ProviderError('retry', 'x', 'rejected', 429)), 'rate_limited')
  assert.equal(providerErrorClass('provider_rejected', new ProviderError('retry', 'x', 'rejected', 400)), 'rejected')
  assert.equal(providerErrorClass('accounting_uncertain', new ProviderError('retry', 'x', 'uncertain', 503)), 'uncertain')
  assert.equal(providerErrorClass('accounting_uncertain', new TypeError('socket hang up')), 'uncertain')
  assert.equal(providerErrorClass('spend_accounting_unavailable', new SpendRefused('busy')), 'none')
  assert.equal(providerErrorClass('scan_timeout', null), 'none')
  assert.equal(providerErrorClass('provider_rate_limited', null), 'rate_limited')
})

// ---- what the real reporter sends ----

test('the real reporter: one error record with the code, job id, attempt and class; no tenant, no request text', () => {
  const records: ErrorRecord[] = []
  resetScanFailureReports()
  const restoreSinks = setErrorSinks([r => { records.push(r) }])
  try {
    reportScanFailure({ id: JOB, attempts: 2 }, 'native_search_accounting_pending', null)
    reportScanFailure({ id: 'cd34'.repeat(6), attempts: 1 }, 'provider_rate_limited', new ProviderError('retry', `rate limited for ${QUERY}`, 'rejected', 429))
    assert.equal(records.length, 2)
    const [a, b] = records as [ErrorRecord, ErrorRecord]
    assert.deepEqual([a.source, a.ref, a.tenant, a.error.name], ['worker', JOB, null, 'ScanFailedError'])
    assert.deepEqual(a.scan, { code: 'native_search_accounting_pending', attempt: 2, provider_error: 'none' })
    assert.deepEqual(b.scan, { code: 'provider_rate_limited', attempt: 1, provider_error: 'rate_limited', provider_status: 429 })
    // `where` names the code, so the alert webhook and Sentry (which send `where`, never the message or ref) say which failure it is,
    // and each code has its own fingerprint (its own once-per-window alert)
    assert.equal(b.where, 'scan-failed:provider_rate_limited')
    assert.match(a.where, /^scan-failed:native_search_accounting/)
    assert.notEqual(a.fingerprint, b.fingerprint)
    assert.ok(!/Ohio|payroll|jane@|customer\.example/.test(JSON.stringify(records)), JSON.stringify(records))
  } finally { restoreSinks() }
})
