// GetFoolish/dazl-qa#48, item 5: the two searches of 2026-12-08 were held as billed ($0.75 each) before the fix. The
// correction (lib/ops/refused-call-correction.ts) releases such a search by rule and is recorded. The fixture is produced
// the way production produced it: the runner as it handles a request whose outcome is not proven (here an immediate 500),
// which leaves exactly the rows read from production: scan failed accounting_uncertain on attempt 1, one
// llm.anthropic.web_search row, reserve 0.75, actual null, status reserved.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { admitTrialScan, linkTrialReservation, trialAllowanceLeft } from '../lib/billing/trial-budget.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { historyJobs } from '../lib/scan/history-jobs.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { recordTrialScan, trialStatus } from '../lib/scan/trial.ts'
import { scanOutcome, SERVICE_UNAVAILABLE_COPY } from '../lib/scan/scan-outcome.ts'
import { CORRECTION_REASON, correctRefusedCall, correctRefusedCalls } from '../lib/ops/refused-call-correction.ts'

const user = { id: 'c'.repeat(32), email: 'qa-fixture@example.test' }
const env = {
  DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '2.25', DAZL_TRIAL_GLOBAL_DAILY_USD: '13.33',
  DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture', DAZL_TRIAL_QA_EXEMPT: '', DAZL_TRIAL_GLOBAL_DAILY_BY_DATE: 'off',
}
const EVIDENCE = 'provider console: HTTP 400 credit balance too low at 18:35:37Z and 18:37:09Z, no usage billed'

async function held(searches: number, body: (x: { raw: Database.Database; db: ReturnType<typeof sqliteDb>; ids: string[]; read: () => Promise<{ allowance: number | undefined; used: number; pools: number[]; jobs: unknown[]; calls: unknown[] }> }) => Promise<void>) {
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const raw = new Database(':memory:')
  try {
    migrateAllSqlite(raw)
    const db = sqliteDb(raw)
    await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'Fixture', 'Fixture', 'x', 'y')", [user.id, user.email])
    await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', 'fixture', ?)", [user.id])
    const ids: string[] = []
    for (let i = 0; i < searches; i++) {
      const admitted = await admitTrialScan(db, user, { env })
      assert.ok(admitted.ok, JSON.stringify(admitted))
      const id = createQueryJob(raw, user.id, { query: `Small businesses in Bristol, UK that signed a new office lease ${i}`, seller: 'Office removals and relocation for small businesses' }) as string
      await linkTrialReservation(db, user.id, admitted.reservation, id)
      await db.run("UPDATE scan_jobs SET funded_by = 'trial' WHERE id = ?", [id])
      recordTrialScan(raw, user.id, id, '203.0.113.9', env as never)
      const job = claimKeyedJob(raw, id)
      assert.ok(job)
      await runJob(raw, job, { master: randomBytes(32), discover: true, enrichImpl: null, fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch })
      ids.push(id)
    }
    const read = async () => ({
      allowance: (await trialAllowanceLeft(db, user.id, { env }))?.left_usd,
      used: trialStatus(raw, user.id, '203.0.113.9', new Date(), env as never).used,
      pools: (await db.all<{ reserved_usd: number }>('SELECT reserved_usd FROM tenant_spend_pools WHERE tenant_id = ? ORDER BY period', [user.id])).map(r => Math.round(r.reserved_usd * 100) / 100),
      jobs: await db.all('SELECT error, attempts, spend_reserved_usd AS run, spend_cap_reserved_usd AS cap FROM scan_jobs WHERE user_id = ? ORDER BY created_at, id', [user.id]),
      calls: await db.all('SELECT kind, status, reserve_usd, actual_usd, reason FROM scan_spend_calls WHERE user_id = ? ORDER BY created_at, id', [user.id]),
    })
    await body({ raw, db, ids, read })
  } finally {
    raw.close()
    for (const [key, value] of Object.entries(old)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
  }
}

test('#48 the two held searches of the walk account: a dry run changes nothing, the correction releases both, a second run is a no-op', async () => {
  await held(2, async ({ db, ids, read }) => {
    const before = await read()
    // the production shape: $1.50 of the $2.25 allowance counted, both rows reserved with no cost
    assert.equal(before.allowance, 0.75)
    assert.deepEqual(before.jobs, [{ error: 'accounting_uncertain', attempts: 1, run: 0.75, cap: 0.75 }, { error: 'accounting_uncertain', attempts: 1, run: 0.75, cap: 0.75 }])
    assert.deepEqual(before.calls, Array(2).fill({ kind: 'llm.anthropic.web_search', status: 'reserved', reserve_usd: 0.75, actual_usd: null, reason: null }))
    assert.ok(before.pools.length > 0 && before.pools.every(v => v === 1.5), `the account's day and month windows carry both reserves: ${JSON.stringify(before.pools)}`)

    const dry = await correctRefusedCalls(db, ids, { write: false, evidence: '' })
    assert.deepEqual(dry.results.map(r => [r.outcome, r.failed, r.released_usd]), [['would_release', [], 0.75], ['would_release', [], 0.75]])
    assert.deepEqual(await read(), before, 'a dry run changes nothing')

    await assert.rejects(correctRefusedCalls(db, ids, { write: true, evidence: 'looks fine' }), /state the evidence/)
    assert.deepEqual(await read(), before, 'no write without the evidence')

    const done = await correctRefusedCalls(db, ids, { write: true, evidence: EVIDENCE, now: 1_796_760_000 })
    assert.deepEqual(done.results.map(r => [r.outcome, r.released_usd]), [['released', 0.75], ['released', 0.75]])
    assert.equal(done.evidence, EVIDENCE)
    assert.ok(!JSON.stringify(done).includes('Bristol') && !JSON.stringify(done).includes('example.test'), 'the record holds no request text and no email')
    const after = await read()
    assert.equal(after.allowance, 2.25, 'the whole allowance is back')
    assert.equal(after.used, 0, 'neither search counts as a used free search')
    assert.ok(after.pools.every(v => v === 0), JSON.stringify(after.pools))
    assert.deepEqual(after.jobs, Array(2).fill({ error: 'provider_rejected', attempts: 1, run: 0, cap: 0 }))
    assert.deepEqual(after.calls, Array(2).fill({ kind: 'llm.anthropic.web_search', status: 'settled', reserve_usd: 0.75, actual_usd: 0, reason: CORRECTION_REASON }))
    // what the customer now reads for them
    for (const j of (await historyJobs(db, user.id)).filter(j => ids.includes(j.id))) assert.equal(scanOutcome(j as never).detail, SERVICE_UNAVAILABLE_COPY)

    const again = await correctRefusedCalls(db, ids, { write: true, evidence: EVIDENCE })
    assert.deepEqual(again.results.map(r => r.outcome), ['already_corrected', 'already_corrected'])
    assert.deepEqual(await read(), after, 'a second run changes nothing')
  })
})

test('#48 the rule refuses anything else, and changes nothing', async () => {
  await held(1, async ({ raw, db, ids, read }) => {
    const [id] = ids
    const before = await read()
    const refuse = async (setup: string, undo: string, why: string) => {
      raw.exec(setup)
      const r = await correctRefusedCall(db, id, { write: true })
      assert.equal(r.outcome, 'not_eligible', why); assert.ok(r.failed.includes(why), `${why}: ${r.failed.join(',')}`)
      raw.exec(undo)
      assert.deepEqual(await read(), before, `${why}: nothing changed`)
    }
    await refuse(`UPDATE scan_jobs SET finished_at = created_at + 30 WHERE id = '${id}'`, `UPDATE scan_jobs SET finished_at = created_at WHERE id = '${id}'`, 'did_not_end_within_seconds')
    await refuse(`UPDATE scan_jobs SET attempts = 2 WHERE id = '${id}'`, `UPDATE scan_jobs SET attempts = 1 WHERE id = '${id}'`, 'not_first_attempt')
    await refuse(`UPDATE scan_jobs SET error = 'timeout' WHERE id = '${id}'`, `UPDATE scan_jobs SET error = 'accounting_uncertain' WHERE id = '${id}'`, 'not_failed_accounting_uncertain')
    await refuse(`UPDATE scan_spend_calls SET kind = 'llm.anthropic' WHERE scan_job_id = '${id}'`, `UPDATE scan_spend_calls SET kind = 'llm.anthropic.web_search' WHERE scan_job_id = '${id}'`, 'paid_step_not_the_discovery_search')
    await refuse(`UPDATE scan_spend_calls SET status = 'kept' WHERE scan_job_id = '${id}'`, `UPDATE scan_spend_calls SET status = 'reserved' WHERE scan_job_id = '${id}'`, 'paid_step_not_reserved_without_cost')
    await refuse(`INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) SELECT 'second', user_id, scan_job_id, 1, 'llm.anthropic', 0.01, 0.01, 'settled', NULL, created_at, created_at FROM scan_spend_calls WHERE scan_job_id = '${id}'`, `DELETE FROM scan_spend_calls WHERE id = 'second'`, 'not_exactly_one_paid_step')
    await refuse(`INSERT INTO scan_model_calls (tenant_id, job_id, attempt, seq, stage, method, outcome, prompt_chars) VALUES ('${user.id}', '${id}', 1, 0, 'discover', 'research', 'ok', 10)`, `DELETE FROM scan_model_calls WHERE job_id = '${id}'`, 'has_recorded_model_calls')
    assert.deepEqual((await correctRefusedCall(db, 'f'.repeat(24), { write: true })).failed, ['scan_not_found'])
    assert.deepEqual((await correctRefusedCall(db, "x' OR 1=1", { write: true })).failed, ['not_a_scan_id'])
  })
})
