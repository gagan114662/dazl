import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteTransaction } from '../lib/db/client.ts'
import { migrateTrial, trialStatus, recordTrialScanStep, operatorKey, TRIAL_SCANS_PER_ACCOUNT, TRIAL_SCANS_PER_IP_PER_DAY } from '../lib/scan/trial.ts'
import { migrateScan, createJob, createQueryJob, cancelJob } from '../lib/scan/store.ts'
import { migrateKeys } from '../lib/llm/key-store.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import type { Provider } from '../lib/llm/provider.ts'
import { scansThisMonth } from '../lib/plans.ts'

const KEY_ENV = { DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-test' }
const setup = () => { const db = new Database(':memory:'); migrateScan(db); migrateTrial(db); return db }
const job = (db: Database.Database, t: string) => { const id = createJob(db, t, { business_name: 'B', industry: 'i', location: 'l' }); db.prepare("UPDATE scan_jobs SET funded_by='trial' WHERE id=?").run(id); return id }
const recordAttempt = (db: Database.Database, tenant: string, id: string, ip: string) =>
  sqliteTransaction(db, t => recordTrialScanStep(t, tenant, id, ip, Math.floor(Date.now() / 1000)))
const setStatus = (db: Database.Database, id: string, status: 'done' | 'failed') => {
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(id)
  db.prepare('UPDATE scan_jobs SET status=? WHERE id=?').run(status, id)
}

test('operator key: absent means trial off; present means anthropic', () => {
  assert.equal(operatorKey({} as unknown as NodeJS.ProcessEnv), null)
  assert.deepEqual(operatorKey(KEY_ENV as unknown as NodeJS.ProcessEnv), { vendor: 'anthropic', key: 'sk-ant-test' })
})

test('per-account cap: 3 non-failed trial scans, then denied with account_cap', () => {
  process.env.DAZL_TRIAL_ANTHROPIC_KEY = 'sk-ant-test'
  try {
    const db = setup()
    for (let i = 0; i < TRIAL_SCANS_PER_ACCOUNT; i++) {
      const t = trialStatus(db, 't1', '1.2.3.4')
      assert.equal(t.funded, true); assert.equal(t.remaining, TRIAL_SCANS_PER_ACCOUNT - i)
      const id = job(db, 't1'); recordAttempt(db, 't1', id, '1.2.3.4')
      setStatus(db, id, 'done')
    }
    const t = trialStatus(db, 't1', '1.2.3.4')
    assert.equal(t.funded, false); assert.equal(t.reason, 'account_cap'); assert.equal(t.remaining, 0)
    // a different account on the same IP is still under its own account cap (IP cap not hit yet)
    assert.equal(trialStatus(db, 't2', '1.2.3.4').funded, true)
  } finally { delete process.env.DAZL_TRIAL_ANTHROPIC_KEY }
})

test('failed trial scans refund the slot', () => {
  process.env.DAZL_TRIAL_ANTHROPIC_KEY = 'sk-ant-test'
  try {
    const db = setup()
    const id = job(db, 't1'); recordAttempt(db, 't1', id, '1.2.3.4')
    setStatus(db, id, 'failed')
    const t = trialStatus(db, 't1', '1.2.3.4')
    assert.equal(t.funded, true); assert.equal(t.remaining, TRIAL_SCANS_PER_ACCOUNT)
  } finally { delete process.env.DAZL_TRIAL_ANTHROPIC_KEY }
})

test('per-IP daily throttle: 9 trial scans per IP per day regardless of account', () => {
  process.env.DAZL_TRIAL_ANTHROPIC_KEY = 'sk-ant-test'
  try {
    const db = setup()
    for (let i = 0; i < TRIAL_SCANS_PER_IP_PER_DAY; i++) {
      const id = job(db, `acct${i}`); recordAttempt(db, `acct${i}`, id, '9.9.9.9')
      setStatus(db, id, 'done')
    }
    const t = trialStatus(db, 'fresh-acct', '9.9.9.9')
    assert.equal(t.funded, false); assert.equal(t.reason, 'ip_throttle')
    // another network is unaffected
    assert.equal(trialStatus(db, 'fresh-acct', '8.8.8.8').funded, true)
  } finally { delete process.env.DAZL_TRIAL_ANTHROPIC_KEY }
})

test('trial scans do not count against the monthly plan quota', () => {
  const db = setup()
  const id = job(db, 't1'); recordAttempt(db, 't1', id, '1.2.3.4')
  setStatus(db, id, 'done')
  assert.equal(scansThisMonth(db, 't1'), 0)
  const own = createJob(db, 't1', { business_name: 'B', industry: 'i', location: 'l' })
  setStatus(db, own, 'done')
  assert.equal(scansThisMonth(db, 't1'), 1)
})

test('not configured: keyless accounts get no_api_key behavior (not funded)', () => {
  delete process.env.DAZL_TRIAL_ANTHROPIC_KEY
  const db = setup()
  const t = trialStatus(db, 't1', '1.2.3.4')
  assert.equal(t.funded, false); assert.equal(t.reason, 'not_configured')
})

test('runner claims trial-funded jobs from keyless accounts and runs them on the operator key', async () => {
  // a trial scan runs only with dazl's trial budget configured (lib/billing/trial-budget.ts)
  const CAPS = { DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-test', DAZL_TRIAL_SCAN_RESERVE_USD: '0.3', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '10',
    TINYFISH_API_KEY: 'tf-fixture', TINYFISH_ENABLED: '1', DAZL_TRIAL_TINYFISH_SEARCH_USD: '0.01', DAZL_TRIAL_TINYFISH_FETCH_USD: '0.01' }
  Object.assign(process.env, CAPS)
  try {
    const db = new Database(':memory:')
    migrateScan(db); migrateKeys(db); migrateTrial(db)
    // keyless tenant: no row in tenant_llm_keys, job funded by the trial (a query scan: its profile is inferred by the model)
    const id = createQueryJob(db, 'keyless', { query: 'dental practices in Toronto hiring a receptionist' })
    db.prepare("UPDATE scan_jobs SET funded_by='trial' WHERE id=?").run(id)
    recordAttempt(db, 'keyless', id, '1.2.3.4')
    const claimed = claimKeyedJob(db)
    assert.equal(claimed?.id, id)
    assert.equal(claimed?.funded_by, 'trial')
    let seenKey = ''
    const prov: Record<'anthropic' | 'openai', Provider> = {
      anthropic: { configuredModel: () => 'claude-sonnet-4-5', research: async () => ({ text: '[]', citedUrls: [] }), complete: async (k: string) => { seenKey = k; return '{}' } },
      openai: { research: async () => ({ text: '[]', citedUrls: [] }) },
    }
    // TinyFish answers nothing here (no network): the scan ends with no companies, after the model ran on the operator key
    const real = globalThis.fetch
    globalThis.fetch = (async () => new Response('', { status: 503 })) as typeof fetch
    try { await runJob(db, claimed!, { providers: prov, judge: null }) } finally { globalThis.fetch = real }
    assert.equal(seenKey, 'sk-ant-test') // operator key, never a tenant key
  } finally { for (const k of Object.keys(CAPS)) delete process.env[k] }
})

test('keyless non-trial jobs are still never claimed', () => {
  const db = new Database(':memory:')
  migrateScan(db); migrateKeys(db); migrateTrial(db)
  createJob(db, 'keyless', { business_name: 'B', industry: 'i', location: 'l' }) // funded_by defaults to 'user'
  assert.equal(claimKeyedJob(db), null)
})

test('cancelled trial scans keep their operator-funded slot; genuine failures still refund', () => {
  process.env.DAZL_TRIAL_ANTHROPIC_KEY = 'sk-ant-test'
  try {
    const db = setup()
    for (let i = 0; i < TRIAL_SCANS_PER_ACCOUNT; i++) { const id = job(db, 't1'); recordAttempt(db, 't1', id, `9.9.9.${i}`); cancelJob(db, 't1', id) }
    const t = trialStatus(db, 't1', '1.2.3.4')
    assert.equal(t.funded, false); assert.equal(t.reason, 'account_cap')
    const db2 = setup()
    const id = job(db2, 't1'); recordAttempt(db2, 't1', id, '1.2.3.4'); setStatus(db2, id, 'failed')
    assert.equal(trialStatus(db2, 't1', '1.2.3.4').remaining, TRIAL_SCANS_PER_ACCOUNT)
  } finally { delete process.env.DAZL_TRIAL_ANTHROPIC_KEY }
})
