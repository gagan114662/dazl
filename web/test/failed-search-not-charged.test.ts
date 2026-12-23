// Owner rule (2026-12-12): a search that failed is never charged. It does not use one of the account's free searches and its cost
// does not count against the account's free allowance, whether or not it had paid for work or saved leads before it failed. A search the
// person stopped themselves is not a failure and keeps the earlier rule. The day-wide ceiling still counts what was really spent: it is
// dazl's own protection, not the person's allowance.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { ledger, trialDay, type LedgerRow } from '../lib/billing/trial-budget.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { trialStatus, TRIAL_SCANS_PER_ACCOUNT } from '../lib/scan/trial.ts'
import { trialCopy } from '../lib/trial-copy.ts'

const NOW = 1_800_000_000, DAY = trialDay(NOW, 'UTC')
const row = (o: Partial<LedgerRow>): LedgerRow => ({ tenant_id: 'T', kind: 'scan', reserve_usd: 0.75, spent_usd: null, day: DAY, created_at: NOW, settled_at: NOW, settled_attempt: 1, status: 'failed', error: 'source_error', attempts: 1, spend_reserved_usd: 0.4, has_saved_leads: true, ...o })

test('a failed search uses no free search and none of the account allowance, even after paid work and saved leads', () => {
  for (const error of ['source_error', 'internal_error', 'scan_timeout', 'provider_rejected', 'provider_error', 'accounting_uncertain']) {
    const l = ledger([row({ error }), row({ error })], 'T', DAY)
    assert.equal(l.attempts, 0, error + ': no free search used')
    assert.equal(l.account, 0, error + ': nothing against the account allowance')
    assert.ok(Math.abs(l.today - 0.8) < 1e-9, error + ': the day-wide ceiling still counts the real spend')
  }
})
test('everything that is not a settled failure keeps counting', () => {
  const one = (o: Partial<LedgerRow>) => ledger([row(o)], 'T', DAY)
  assert.deepEqual([one({ status: 'done', error: null }).attempts, one({ status: 'done', error: null }).account], [1, 0.4], 'a finished search')
  assert.deepEqual([one({ error: 'cancelled' }).attempts, one({ error: 'cancelled' }).account], [1, 0.4], 'a search the person stopped')
  assert.deepEqual([one({ settled_at: null, settled_attempt: null }).attempts, one({ settled_at: null, settled_attempt: null }).account], [1, 0.75], 'a failure whose run has not settled holds its full reserve')
  assert.equal(one({ status: 'queued' }).attempts, 1, 'queued for a retry')
  assert.equal(one({ settled_attempt: 0 }).attempts, 1, 'an earlier attempt\'s settle')
  assert.equal(ledger([row({ tenant_id: 'other' })], 'T', DAY).today, 0.4, 'another account\'s failure still counts toward the day')
})
test('the free-search counter the person sees agrees: failed searches are not used ones', () => {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  const env = { DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture', NODE_ENV: 'test' } as never
  db.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES ('T', 't@example.test', 'n', 'b', 'x', 'y')").run()
  const add = (id: string, status: string, error: string | null, settled: boolean) => {
    db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, error, created_at, spend_reserved_usd) VALUES (?, 'T', 'b', 'i', 'l', 'running', ?, ?, 0.4)").run(id, error, NOW)
    db.prepare("INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, ?, 'Fixture', 's', 'https://example.test/s')").run(id, id)
    db.prepare('UPDATE scan_jobs SET status = ? WHERE id = ?').run(status, id)
    db.prepare("INSERT INTO trial_scans (tenant_id, job_id, ip_hash, created_at) VALUES ('T', ?, 'h', ?)").run(id, NOW)
    db.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, settled_at, settled_attempt, kind) VALUES (?, 'T', ?, 0.75, ?, ?, ?, ?, 'scan')").run('r' + id, id, DAY, NOW, settled ? NOW : null, settled ? Number((db.prepare('SELECT attempts AS a FROM scan_jobs WHERE id = ?').get(id) as { a: number }).a) : null)
  }
  const used = () => (trialStatus(db as never, 'T', '1.1.1.1', new Date(NOW * 1000), env) as { used: number }).used
  add('f1', 'failed', 'source_error', true); add('f2', 'failed', 'accounting_uncertain', true)
  assert.equal(used(), 0, 'two settled failures with spend and saved leads use nothing')
  add('c1', 'failed', 'cancelled', true); assert.equal(used(), 1, 'a search the person stopped is a used one')
  add('d1', 'done', null, true); assert.equal(used(), 2)
  add('u1', 'failed', 'source_error', false); assert.equal(used(), 3, 'a failure still settling holds its place')
  assert.ok(TRIAL_SCANS_PER_ACCOUNT >= 3)
})
test('#1727 #1862 the used-up line states the same rule as the count: a failed search that cost something is not a used one', () => {
  const attempts = (o: Partial<LedgerRow>) => ledger([row(o)], 'T', DAY).attempts
  assert.deepEqual([attempts({ spend_reserved_usd: 0.4 }), attempts({ status: 'done', error: 'trial_budget_reached', candidates: 0 }), attempts({ error: 'cancelled' })], [0, 0, 1])
  for (const blocked of ['account_cap', 'attempts_cap']) {
    const { text } = trialCopy({ funded: false, remaining: 0, cap: TRIAL_SCANS_PER_ACCOUNT, blocked })
    assert.doesNotMatch(text, /failed attempt that cost something counts/)
    assert.match(text, /a search that failed, or stopped at its spending limit before finding any company, does not count; one you stopped yourself does/)
  }
})
