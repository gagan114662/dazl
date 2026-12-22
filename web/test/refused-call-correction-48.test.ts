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
import { sqliteDb, sqliteTransaction } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { historyJobs } from '../lib/scan/history-jobs.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { recordTrialScanStep, trialStatus } from '../lib/scan/trial.ts'
import { scanOutcome, SERVICE_UNAVAILABLE_COPY } from '../lib/scan/scan-outcome.ts'
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CORRECTION_ACTION, CORRECTION_REASON, correctRefusedCalls, parseRunEvidence, runCorrection, type RunEvidence } from '../lib/ops/refused-call-correction.ts'

const user = { id: 'c'.repeat(32), email: 'qa-fixture@example.test' }
const env = {
  DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '2.25', DAZL_TRIAL_GLOBAL_DAILY_USD: '13.33',
  DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture', DAZL_TRIAL_QA_EXEMPT: '', DAZL_TRIAL_GLOBAL_DAILY_BY_DATE: 'off',
}
const REF = 'provider console 2026-12-08 18:35Z: credit balance too low, usage 0'
// what the operator states for ONE run: the provider's status, its error type, and where that was read
const ev = (job: string, status = 400, errorType = 'invalid_request_error', reference = REF): RunEvidence => ({ job, status, errorType, reference })
const OPERATOR = 'ops-fixture'
const audits = (db: ReturnType<typeof sqliteDb>) => db.all<{ tenant_id: string; actor_id: string; actor_kind: string; action: string; resource_id: string; summary: string; at: number }>('SELECT tenant_id, actor_id, actor_kind, action, resource_id, summary, at FROM audit_events WHERE action = ? ORDER BY seq', [CORRECTION_ACTION])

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
      sqliteTransaction(raw, t => recordTrialScanStep(t, user.id, id, '203.0.113.9', Math.floor(Date.now() / 1000), env))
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

test('#48 the two held searches of the walk account: a dry run changes nothing, the correction releases both in one transaction with an audit row each, a second run is a no-op', async () => {
  await held(2, async ({ db, ids, read }) => {
    const before = await read()
    // the production shape: both rows reserved with no cost. Owner rule 2026-12-12: a failed search is never charged to the
    // account's allowance (test/failed-search-not-charged.test.ts), so the allowance is whole before the correction too; the
    // correction still clears the jobs' own reserve records and the account's day and month windows below.
    assert.equal(before.allowance, 2.25)
    assert.deepEqual(before.jobs, [{ error: 'accounting_uncertain', attempts: 1, run: 0.75, cap: 0.75 }, { error: 'accounting_uncertain', attempts: 1, run: 0.75, cap: 0.75 }])
    assert.deepEqual(before.calls, Array(2).fill({ kind: 'llm.anthropic.web_search', status: 'reserved', reserve_usd: 0.75, actual_usd: null, reason: null }))
    assert.ok(before.pools.length > 0 && before.pools.every(v => v === 1.5), `the account's day and month windows carry both reserves: ${JSON.stringify(before.pools)}`)
    const dir = mkdtempSync(join(tmpdir(), 'correction-48-'))
    const runs = ids.map(id => ev(id))

    const dry = await runCorrection(db, { runs, write: false })
    assert.deepEqual(dry.results.map(r => [r.outcome, r.failed, r.released_usd]), [['would_release', [], 0.75], ['would_release', [], 0.75]])
    assert.deepEqual(await read(), before, 'a dry run changes nothing')
    assert.deepEqual(await audits(db), [])

    // review blocker 1: nothing is written unless the operator is named and the record can be saved FIRST
    await assert.rejects(runCorrection(db, { runs, write: true, record: join(dir, 'a.json') }), /--operator/)
    await assert.rejects(runCorrection(db, { runs, write: true, operator: OPERATOR }), /--record/)
    await assert.rejects(runCorrection(db, { runs, write: true, operator: OPERATOR, record: join(dir, 'no-such-folder', 'a.json') }), /record/)
    assert.deepEqual(await read(), before, 'a record that cannot be saved: the database is not changed')
    assert.deepEqual(await audits(db), [])
    assert.deepEqual(readdirSync(dir), [])

    const file = join(dir, 'record.json')
    const done = await runCorrection(db, { runs, write: true, operator: OPERATOR, record: file, now: 1_796_760_000 })
    assert.equal(done.state, 'complete')
    assert.deepEqual(done.results.map(r => [r.outcome, r.released_usd]), [['released', 0.75], ['released', 0.75]])
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(saved, JSON.parse(JSON.stringify(done)), 'the saved record is the complete one')
    assert.deepEqual([saved.operator, saved.at, saved.runs.length], [OPERATOR, 1_796_760_000, 2])
    assert.deepEqual(saved.results[0].after, { error: 'provider_rejected', run_reserved_usd: 0, cap_reserved_usd: 0, spend_row_status: 'settled', actual_usd: 0 })
    assert.ok(!JSON.stringify(done).includes('Bristol') && !JSON.stringify(done).includes('example.test'), 'the record holds no request text and no email')
    assert.deepEqual(readdirSync(dir), ['record.json'], 'no temporary file is left')
    const after = await read()
    assert.equal(after.allowance, 2.25, 'the whole allowance is back')
    assert.equal(after.used, 0, 'neither search counts as a used free search')
    assert.ok(after.pools.every(v => v === 0), JSON.stringify(after.pools))
    assert.deepEqual(after.jobs, Array(2).fill({ error: 'provider_rejected', attempts: 1, run: 0, cap: 0 }))
    assert.deepEqual(after.calls, Array(2).fill({ kind: 'llm.anthropic.web_search', status: 'settled', reserve_usd: 0.75, actual_usd: 0, reason: CORRECTION_REASON }))
    // the audit rows in the database: who, when, which rows, the evidence, before and after
    const rows = await audits(db)
    assert.deepEqual(rows.map(r => [r.tenant_id, r.actor_id, r.actor_kind, r.resource_id, r.at]), ids.map(id => [user.id, OPERATOR, 'support', id, 1_796_760_000]))
    const sum = JSON.parse(rows[0].summary)
    assert.deepEqual([sum.evidence, sum.provider_status, sum.provider_error_type], [REF, 400, 'invalid_request_error'])
    assert.deepEqual([sum.before_error, sum.after_error, sum.before_row_status, sum.after_row_status, sum.before_run_reserved_usd, sum.after_run_reserved_usd, sum.before_cap_reserved_usd, sum.after_cap_reserved_usd, sum.released_usd],
      ['accounting_uncertain', 'provider_rejected', 'reserved', 'settled', 0.75, 0, 0.75, 0, 0.75])
    assert.equal(typeof sum.spend_row, 'string')
    // what the customer now reads for them
    for (const j of (await historyJobs(db, user.id)).filter(j => ids.includes(j.id))) assert.equal(scanOutcome(j as never).detail, SERVICE_UNAVAILABLE_COPY)

    const file2 = join(dir, 'record-2.json')
    const again = await runCorrection(db, { runs, write: true, operator: OPERATOR, record: file2 })
    assert.equal(again.state, 'nothing_changed', 'the second run says that it changed nothing')
    assert.deepEqual(again.results.map(r => r.outcome), ['already_corrected', 'already_corrected'])
    assert.deepEqual(await read(), after, 'a second run changes nothing')
    assert.equal((await audits(db)).length, 2, 'and writes no second audit row')
    assert.equal(JSON.parse(readFileSync(file2, 'utf8')).state, 'nothing_changed')
    await assert.rejects(runCorrection(db, { runs, write: true, operator: OPERATOR, record: file2 }), /exists/, 'a record is never overwritten')
  })
})

test('#48 review: a failure while applying leaves nothing changed, for every search, and the record says so', async () => {
  await held(2, async ({ raw, db, ids, read }) => {
    const before = await read()
    const dir = mkdtempSync(join(tmpdir(), 'correction-48-'))
    // the second search cannot be written: the first one's changes and its audit row must go with it
    raw.exec(`CREATE TRIGGER fixture_refuse BEFORE UPDATE OF error ON scan_jobs WHEN OLD.id = '${ids[1]}' BEGIN SELECT RAISE(ABORT, 'fixture: refused'); END`)
    const file = join(dir, 'record.json')
    await assert.rejects(runCorrection(db, { runs: ids.map(id => ev(id)), write: true, operator: OPERATOR, record: file }), /fixture: refused/)
    assert.deepEqual(await read(), before)
    assert.deepEqual(await audits(db), [])
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.state, 'failed_nothing_changed')
    assert.deepEqual([saved.operator, saved.runs.length, saved.results.length], [OPERATOR, 2, 2])
    assert.ok(existsSync(file))
  })
})

test('#48 the rule refuses anything else, and changes nothing', async () => {
  await held(1, async ({ raw, db, ids, read }) => {
    const [id] = ids
    // Make the cross-second case deterministic. A call can occur after the
    // creation second and still be inside the original scan interval.
    raw.prepare('UPDATE scan_jobs SET created_at = created_at - 1 WHERE id = ?').run(id)
    const times = () => raw.prepare('SELECT created_at, finished_at FROM scan_jobs WHERE id = ?').get(id) as { created_at: number; finished_at: number }
    const original = times()
    assert.ok(original.finished_at > original.created_at)
    const before = await read()
    const one = async (e: RunEvidence[]) => (await correctRefusedCalls(db, e, { write: true, operator: OPERATOR })).results[0]
    const refuse = async (setup: string, undo: string, why: string) => {
      raw.exec(setup)
      const r = await one([ev(id)])
      assert.equal(r.outcome, 'not_eligible', why); assert.ok(r.failed.includes(why), `${why}: ${r.failed.join(',')}`)
      raw.exec(undo)
      assert.deepEqual(await read(), before, `${why}: nothing changed`)
    }
    await refuse(`UPDATE scan_jobs SET finished_at = created_at + 30 WHERE id = '${id}'`, `UPDATE scan_jobs SET finished_at = ${original.finished_at} WHERE id = '${id}'`, 'did_not_end_within_seconds')
    assert.deepEqual(times(), original, 'the duration rejection restores the full scan interval')
    await refuse(`UPDATE scan_jobs SET attempts = 2 WHERE id = '${id}'`, `UPDATE scan_jobs SET attempts = 1 WHERE id = '${id}'`, 'not_first_attempt')
    await refuse(`UPDATE scan_jobs SET error = 'timeout' WHERE id = '${id}'`, `UPDATE scan_jobs SET error = 'accounting_uncertain' WHERE id = '${id}'`, 'not_failed_accounting_uncertain')
    await refuse(`UPDATE scan_spend_calls SET kind = 'llm.anthropic' WHERE scan_job_id = '${id}'`, `UPDATE scan_spend_calls SET kind = 'llm.anthropic.web_search' WHERE scan_job_id = '${id}'`, 'paid_step_not_the_discovery_search')
    await refuse(`UPDATE scan_spend_calls SET status = 'kept' WHERE scan_job_id = '${id}'`, `UPDATE scan_spend_calls SET status = 'reserved' WHERE scan_job_id = '${id}'`, 'paid_step_not_reserved_without_cost')
    await refuse(`INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) SELECT 'second', user_id, scan_job_id, 1, 'llm.anthropic', 0.01, 0.01, 'settled', NULL, created_at, created_at FROM scan_spend_calls WHERE scan_job_id = '${id}'`, `DELETE FROM scan_spend_calls WHERE id = 'second'`, 'not_exactly_one_paid_step')
    await refuse(`INSERT INTO scan_model_calls (tenant_id, job_id, attempt, seq, stage, method, outcome, prompt_chars) VALUES ('${user.id}', '${id}', 1, 0, 'discover', 'research', 'ok', 10)`, `DELETE FROM scan_model_calls WHERE job_id = '${id}'`, 'has_recorded_model_calls')
    assert.deepEqual((await one([ev('f'.repeat(24))])).failed, ['scan_not_found'])
    assert.deepEqual((await one([ev("x' OR 1=1")])).failed, ['not_a_scan_id'])

    // Review item 7. The fixture's rows were left by an immediate 500, and the rows of an immediate 400 are the same: the stored
    // rows never qualify a search on their own. Each run needs the operator's positive evidence of a refusal on the allow-list.
    const noEvidence = (await correctRefusedCalls(db, [], { write: true, operator: OPERATOR, jobs: [id] })).results[0]
    assert.deepEqual([noEvidence.outcome, noEvidence.failed], ['not_eligible', ['no_refusal_evidence_for_this_run']])
    for (const [status, type] of [[500, 'api_error'], [529, 'overloaded_error'], [400, 'api_error'], [429, 'rate_limit_error'], [404, 'invalid_request_error'], [409, 'invalid_request_error']] as const) {
      const r = await one([ev(id, status, type)])
      assert.deepEqual([r.outcome, r.failed], ['not_eligible', ['evidence_is_not_a_proven_refusal']], `${status} ${type}`)
    }
    for (const reference of ['looks fine', 'x'.repeat(121), 'A'.repeat(40)]) assert.deepEqual((await one([ev(id, 400, 'invalid_request_error', reference)])).failed, ['evidence_reference_not_usable'], reference.slice(0, 12))
    // evidence stated for another run does not carry over
    assert.deepEqual((await correctRefusedCalls(db, [ev('e'.repeat(24))], { write: true, operator: OPERATOR, jobs: [id] })).results.find(r => r.job === id)?.failed, ['no_refusal_evidence_for_this_run'])
    assert.deepEqual(await read(), before)
    assert.deepEqual(await audits(db), [])
    await assert.rejects(correctRefusedCalls(db, [ev(id)], { write: true, operator: ' ' }), /--operator/)
    assert.deepEqual(parseRunEvidence(`${id}=400,invalid_request_error,${REF}`), ev(id))
    assert.equal(parseRunEvidence(`${id}=400`), null)
    assert.equal((await one([ev(id, 402, 'billing_error')])).outcome, 'released')
  })
})
