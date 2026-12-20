// #1910: a free search that ends finished with no lead saved gives the free search back, once per account, ever.
// (After #2387 such a search ends finished and partial instead of failed, so it used one of the account's free searches: a new
// account whose first search found nothing lost a free search.) The give-back is written on the reservation by the statement
// that settles it (lib/billing/trial-budget.ts settleTrialReservation), under the lock every admission takes, so two searches
// ending together cannot both get it. It is never given for a search the person stopped, for one that failed (a failed search
// has its own rule and its own daily limit), or for one that saved a lead. What the search cost stays counted as money.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { ledger, settlePinnedTrialReservation, settleTrialReservation, emptySearchGivenBack, trialAllowanceLeft, trialDay, type LedgerRow } from '../lib/billing/trial-budget.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { trialStatus } from '../lib/scan/trial.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { EMPTY_SEARCH_NOT_COUNTED } from '../lib/trial-copy.ts'
import { readFileSync } from 'node:fs'
import { readTrialStatus } from '../lib/scan/trial.ts'
import { bothEngines } from './helpers/engines.ts'
import type { Db } from '../lib/db/client.ts'

const NOW = 1_800_000_000, DAY = trialDay(NOW, 'UTC')
const ENV = { DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture', DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '5', DAZL_TRIAL_GLOBAL_DAILY_USD: '10', NODE_ENV: 'test' } as never

function store() {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  const account = (id: string) => db.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')").run(id, `${id}@example.test`)
  account('T')
  // one free search as admission and the scan route leave it: a job, its trial_scans row, its reservation not yet settled
  const search = (id: string, o: { status?: string; error?: string | null; leads?: number; tenant?: string; candidates?: number } = {}) => {
    const tenant = o.tenant ?? 'T'
    db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, created_at, spend_reserved_usd, funded_by, candidates) VALUES (?, ?, 'b', 'i', 'l', 'running', ?, 0.4, 'trial', ?)").run(id, tenant, NOW, o.candidates ?? 12)
    for (let i = 0; i < (o.leads ?? 0); i++) db.prepare("INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, ?, 'Fixture', 's', 'https://example.test/s')").run(`${id}-l${i}`, id)
    db.prepare('UPDATE scan_jobs SET status = ?, error = ?, attempts = 1 WHERE id = ?').run(o.status ?? 'done', o.error ?? null, id)
    db.prepare('INSERT INTO trial_scans (tenant_id, job_id, ip_hash, created_at) VALUES (?, ?, \'h\', ?)').run(tenant, id, NOW)
    db.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, kind) VALUES (?, ?, ?, 0.75, ?, ?, 'scan')").run('r-' + id, tenant, id, DAY, NOW)
  }
  const settle = (id: string) => settleTrialReservation(db, id, 1, NOW + 5, ENV)
  const used = (tenant = 'T') => (trialStatus(db as never, tenant, '203.0.113.7', new Date(NOW * 1000), ENV) as { used: number }).used
  const reservation = (id: string) => db.prepare('SELECT settled_at, settled_attempt, given_back_at FROM trial_reservations WHERE job_id = ?').all(id) as { settled_at: number | null; settled_attempt: number | null; given_back_at: number | null }[]
  // settled exactly once: one row, settled by the attempt that ran, at the time of its first settle
  const settledOnce = (id: string) => { const r = reservation(id); assert.equal(r.length, 1, id); assert.deepEqual([r[0].settled_at, r[0].settled_attempt], [NOW + 5, 1], `${id} is settled once`) }
  const givenBack = () => (db.prepare('SELECT job_id FROM trial_reservations WHERE given_back_at IS NOT NULL ORDER BY job_id').all() as { job_id: string }[]).map(r => r.job_id)
  // what admission counts, from the same rows
  const admission = async (tenant = 'T') => {
    const rows = await sqliteDb(db).all<LedgerRow>(`SELECT r.tenant_id, r.kind, r.reserve_usd, r.spent_usd, r.day, r.created_at, r.settled_at, r.settled_attempt, r.given_back_at, j.status, j.error, j.candidates, j.attempts, j.spend_reserved_usd, j.spend_cap_reserved_usd
      FROM trial_reservations r LEFT JOIN scan_jobs j ON j.id = r.job_id WHERE r.tenant_id = ?`, [tenant])
    return ledger(rows, tenant, DAY)
  }
  return { db, account, search, settle, used, settledOnce, givenBack, admission }
}

test('a free search that ends with no lead saved is given back, and what it cost stays counted', async () => {
  const s = store()
  s.search('a')
  assert.equal(s.used(), 1, 'while it runs it holds its place')
  await s.settle('a')
  s.settledOnce('a')
  assert.deepEqual(s.givenBack(), ['a'])
  assert.equal(s.used(), 0, 'the counter the person sees: not a used search')
  const l = await s.admission()
  assert.equal(l.attempts, 0, 'admission agrees')
  assert.ok(Math.abs(l.account - 0.4) < 1e-9 && Math.abs(l.today - 0.4) < 1e-9, 'its cost still counts against the account allowance and the day')
  const left = await trialAllowanceLeft(sqliteDb(s.db), 'T', { now: NOW + 10, env: ENV })
  assert.ok(left && Math.abs(left.total_usd - left.left_usd - 0.4) < 1e-9, 'the allowance shown is charged what the search cost')
  assert.equal(await emptySearchGivenBack(sqliteDb(s.db), 'T', 'a'), true)
})

test('the second search with no lead is not given back: once per account, ever', async () => {
  const s = store()
  s.search('a'); await s.settle('a')
  s.search('b'); await s.settle('b')
  s.search('c'); await s.settle('c')
  for (const id of ['a', 'b', 'c']) s.settledOnce(id)
  assert.deepEqual(s.givenBack(), ['a'])
  assert.equal(s.used(), 2)
  assert.equal((await s.admission()).attempts, 2)
  assert.equal(await emptySearchGivenBack(sqliteDb(s.db), 'T', 'b'), false)
  // deleting the search that was given back does not hand the give-back to the next one: it is a record, not a rule over what is left
  s.db.prepare("DELETE FROM scan_jobs WHERE id = 'a'").run()
  s.search('d'); await s.settle('d')
  assert.deepEqual(s.givenBack(), ['a'])
  // another account has its own
  s.account('U'); s.search('u1', { tenant: 'U' }); await s.settle('u1')
  assert.deepEqual(s.givenBack(), ['a', 'u1'])
  assert.equal(s.used('U'), 0)
})

test('two searches with no lead that end together give back one', async () => {
  const s = store()
  s.search('a'); s.search('b')
  await Promise.all([s.settle('a'), s.settle('b')])
  s.settledOnce('a'); s.settledOnce('b')
  assert.equal(s.givenBack().length, 1)
  assert.equal(s.used(), 1)
  assert.equal((await s.admission()).attempts, 1)
  // and the store itself refuses a second one, whoever writes it
  assert.throws(() => s.db.prepare('UPDATE trial_reservations SET given_back_at = ? WHERE given_back_at IS NULL').run(NOW), /UNIQUE/)
})

test('a search that saved a lead is not given back, and does not use up the give-back', async () => {
  const s = store()
  s.search('kept', { leads: 1 }); await s.settle('kept')
  s.settledOnce('kept')
  assert.deepEqual(s.givenBack(), [])
  assert.equal(s.used(), 1)
  s.search('empty'); await s.settle('empty')
  assert.deepEqual(s.givenBack(), ['empty'])
  assert.equal(s.used(), 1)
})

test('a search the person stopped, or one that failed, is never given back this way', async () => {
  const s = store()
  s.search('stopped', { status: 'failed', error: 'cancelled' }); await s.settle('stopped')
  s.search('stopped-early', { status: 'done', error: 'stopped_early' }); await s.settle('stopped-early')
  // refused before it ran: the failed-search rule already gives it back (bounded by its own daily limit); it does not use this one up
  s.search('refused', { status: 'failed', error: 'provider_rejected' }); await s.settle('refused')
  for (const id of ['stopped', 'stopped-early', 'refused']) s.settledOnce(id)
  assert.deepEqual(s.givenBack(), [])
  assert.equal(s.used(), 2, 'the two the person stopped are used; the refused one is not')
  s.search('empty'); await s.settle('empty')
  assert.deepEqual(s.givenBack(), ['empty'], 'the give-back was still there for the first search that ran and found nothing')
  assert.equal(s.used(), 2)
})

test('settling again changes nothing, and a locally pinned run settles the same way', async () => {
  const s = store()
  s.search('a'); await s.settle('a'); await settleTrialReservation(s.db, 'a', 1, NOW + 99, ENV)
  assert.deepEqual(s.givenBack(), ['a'])
  assert.equal(s.used(), 0)
  const t = store()
  t.search('p1'); t.search('p2')
  await settlePinnedTrialReservation(t.db, 'T', 'p1', 1, NOW + 5, ENV); await settlePinnedTrialReservation(t.db, 'T', 'p2', 1, NOW + 5, ENV)
  t.settledOnce('p1'); t.settledOnce('p2')
  assert.deepEqual(t.givenBack(), ['p1'])
  assert.equal(t.used(), 1)
})

test('a store where the give-back cannot be decided still settles the reservation', async () => {
  const s = store()
  s.search('a')
  s.db.exec('DROP TABLE tenant_plans')
  await settleTrialReservation(s.db, 'a', 1, NOW + 5, { ...(ENV as object), DAZL_PRO_INCLUDED_SEARCHES: '50', DAZL_PRO_SCAN_RESERVE_USD: '1' } as never)
  s.settledOnce('a')
})

test('the result screen says nothing was found, that the search was not counted, and what to change', () => {
  const job = { id: 'a', status: 'done', error: null, candidates: 0, verified: 0, needs_review: 0, dropped: 0, lead_count: 0, search_hits: 0, funded_by: 'trial' }
  const plain = scanOutcome(job as never), told = scanOutcome({ ...job, trial_given_back: true } as never)
  assert.equal(plain.not_counted, undefined, 'never promised for a search that was counted')
  assert.equal(told.not_counted, EMPTY_SEARCH_NOT_COUNTED)
  assert.deepEqual([told.kind, told.label, told.detail], [plain.kind, plain.label, plain.detail], 'what the search found is said as before')
  assert.match(EMPTY_SEARCH_NOT_COUNTED, /^This search saved no leads, so it was not counted as one of your free searches; [^.]+\.$/, 'one sentence')
  // a search that dropped everything it found says the same; one that is not finished, or failed, never does
  assert.equal(scanOutcome({ ...job, candidates: 12, dropped: 12, trial_given_back: true } as never).not_counted, EMPTY_SEARCH_NOT_COUNTED)
  assert.equal(scanOutcome({ ...job, status: 'failed', error: 'cancelled', trial_given_back: true } as never).not_counted, undefined)
  assert.equal(scanOutcome({ ...job, status: 'running', trial_given_back: true } as never).not_counted, undefined)
  // both no-lead screens show the sentence the outcome carries
  for (const f of ['../app/app/leads/leads-client.tsx', '../app/app/leads/no-leads-help.tsx'])
    assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'), /outcome\??\.not_counted && <p[^>]*data-testid="search-not-counted"/, f)
})

// The same rule on both stores, through the shared db layer (the [pg] twin runs in CI with DAZL_REQUIRE_PG=1): what is given back,
// that two settles racing on separate connections give back one, a paid plan's included search, and the tenant.
const PRO_ENV = { ...(ENV as object), DAZL_PRO_INCLUDED_SEARCHES: '5', DAZL_PRO_SCAN_RESERVE_USD: '1' } as never
const seed = (db: Db) => {
  const account = async (id: string, plan?: 'pro') => {
    await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')", [id, `${id}@example.test`])
    if (plan) await db.run('INSERT INTO tenant_plans (tenant_id, plan) VALUES (?, ?)', [id, plan])
  }
  const search = async (tenant: string, id: string) => {
    await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, created_at, spend_reserved_usd, funded_by, attempts, finished_at) VALUES (?, ?, 'b', 'i', 'l', 'done', ?, 0.4, 'trial', 1, ?)", [id, tenant, NOW, NOW])
    await db.run("INSERT INTO trial_scans (tenant_id, job_id, ip_hash, created_at) VALUES (?, ?, 'h', ?)", [tenant, id, NOW])
    await db.run("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, kind) VALUES (?, ?, ?, 0.75, ?, ?, 'scan')", ['r-' + id, tenant, id, DAY, NOW])
  }
  const givenBack = async (tenant: string) => (await db.all<{ job_id: string }>('SELECT job_id FROM trial_reservations WHERE tenant_id = ? AND given_back_at IS NOT NULL ORDER BY job_id', [tenant])).map(r => r.job_id)
  const used = async (tenant: string, env: unknown = ENV) => (await readTrialStatus(db, tenant, '203.0.113.7', new Date(NOW * 1000), env as never)).used
  const counted = async (tenant: string) => {
    const rows = await db.all<LedgerRow>(`SELECT r.tenant_id, r.kind, r.reserve_usd, r.spent_usd, r.day, r.created_at, r.settled_at, r.settled_attempt, r.given_back_at, j.status, j.error, j.candidates, j.attempts, j.spend_reserved_usd, j.spend_cap_reserved_usd
      FROM trial_reservations r LEFT JOIN scan_jobs j ON j.id = r.job_id AND j.user_id = r.tenant_id WHERE r.tenant_id = ?`, [tenant])
    return ledger(rows, tenant, DAY)
  }
  return { account, search, givenBack, used, counted }
}

bothEngines('#1910 the give-back is one per account on both stores, and its cost stays on the account and the day', async ({ db }) => {
  const s = seed(db)
  await s.account('T'); await s.account('U')
  await s.search('T', 'a'); await settleTrialReservation(db, 'a', 1, NOW + 5, ENV)
  await s.search('T', 'b'); await settleTrialReservation(db, 'b', 1, NOW + 6, ENV)
  assert.deepEqual(await s.givenBack('T'), ['a'])
  assert.equal(await s.used('T'), 1)
  const l = await s.counted('T')
  assert.equal(l.attempts, 1, 'admission agrees with the counter')
  assert.ok(Math.abs(l.account - 0.8) < 1e-9 && Math.abs(l.today - 0.8) < 1e-9, 'both searches cost what they cost, given back or not')
  // only its own account can read that it was given back
  assert.equal(await emptySearchGivenBack(db, 'T', 'a'), true)
  assert.equal(await emptySearchGivenBack(db, 'U', 'a'), false)
  assert.equal(await emptySearchGivenBack(db, 'T', 'b'), false)
  // another account's give-back is its own
  await s.search('U', 'u1'); await settleTrialReservation(db, 'u1', 1, NOW + 7, ENV)
  assert.deepEqual(await s.givenBack('U'), ['u1'])
  assert.deepEqual(await s.givenBack('T'), ['a'])
})

bothEngines('#1910 searches with no lead that end at the same moment give back one, and every one is settled', async ({ db }) => {
  const s = seed(db)
  await s.account('T')
  const ids = ['a', 'b', 'c', 'd']
  for (const id of ids) await s.search('T', id)
  await Promise.all(ids.map(id => settleTrialReservation(db, id, 1, NOW + 5, ENV)))
  assert.equal((await s.givenBack('T')).length, 1)
  assert.equal(Number((await db.get<{ n: number }>('SELECT count(*) AS n FROM trial_reservations WHERE tenant_id = ? AND settled_at IS NOT NULL AND settled_attempt = 1', ['T']))!.n), ids.length)
  assert.equal(await s.used('T'), ids.length - 1)
  assert.equal((await s.counted('T')).attempts, ids.length - 1)
}, { pgMax: 4 })

bothEngines("#1910 a paid plan's included search is never given back; the same account without included searches is on the free rule", async ({ db }) => {
  const s = seed(db)
  await s.account('P', 'pro'); await s.account('F'); await s.account('Q', 'pro')
  await s.search('P', 'p1'); await settleTrialReservation(db, 'p1', 1, NOW + 5, PRO_ENV)
  assert.deepEqual(await s.givenBack('P'), [])
  assert.equal(await s.used('P', PRO_ENV), 1, "it uses one of the month's searches")
  assert.equal(await emptySearchGivenBack(db, 'P', 'p1'), false)
  // a free account on the same deployment keeps its give-back
  await s.search('F', 'f1'); await settleTrialReservation(db, 'f1', 1, NOW + 5, PRO_ENV)
  assert.deepEqual(await s.givenBack('F'), ['f1'])
  // no included searches configured: a Pro account runs on the free searches, by the free rule
  await s.search('Q', 'q1'); await settleTrialReservation(db, 'q1', 1, NOW + 5, ENV)
  assert.deepEqual(await s.givenBack('Q'), ['q1'])
})
