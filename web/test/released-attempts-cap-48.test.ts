// GetFoolish/dazl-qa#48, review of PR #2194 (item 6): a refused search gives its free search back, so without a limit of its own a
// refusal could be repeated without end (only the network's 9 a day stopped it). An account whose last few free searches of the
// day were all given back is refused until tomorrow, in plain words.
import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { admitTrialScan, linkTrialReservation, RELEASED_ATTEMPTS_PER_DAY, trialRefusal } from '../lib/billing/trial-budget.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { TRIAL_REFUSAL_COPY, trialCopy } from '../lib/trial-copy.ts'

const env = { DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '2.25', DAZL_TRIAL_GLOBAL_DAILY_USD: '100', DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture', DAZL_TRIAL_QA_EXEMPT: '', DAZL_TRIAL_GLOBAL_DAILY_BY_DATE: 'off' }
const NOW = 1_796_760_000 // one platform day for every step
const user = { id: 'd'.repeat(32), email: 'qa-fixture@example.test' }, other = { id: 'e'.repeat(32), email: 'other-fixture@example.test' }

async function withStore(body: (x: { raw: Database.Database; db: ReturnType<typeof sqliteDb>; search: (u: typeof user, at: number, end: 'refused' | 'found' | 'running') => Promise<string> }) => Promise<void>) {
  const raw = new Database(':memory:')
  try {
    migrateAllSqlite(raw)
    const db = sqliteDb(raw)
    for (const [i, u] of [user, other].entries()) {
      await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'Fixture', 'Fixture', 'x', 'y')", [u.id, u.email])
      await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)", [`fixture-${i}`, u.id])
    }
    // one admitted free search, ended the way the runner ends it: refused before it ran (released), or finished with spend
    const search = async (u: typeof user, at: number, end: 'refused' | 'found' | 'running') => {
      const a = await admitTrialScan(db, u, { env, now: at })
      assert.ok(a.ok, JSON.stringify(a))
      const id = createQueryJob(raw, u.id, { query: 'Dental clinics opening a new location', seller: 'Clinic fit-out contractor' }) as string
      await linkTrialReservation(db, u.id, a.reservation, id)
      // pending -> running -> ended, the only order the store allows
      await db.run("UPDATE scan_jobs SET funded_by = 'trial', status = 'running', claimed_at = ?, attempts = 1, created_at = ? WHERE id = ?", [at, at, id])
      if (end === 'running') return id
      await db.run(`UPDATE scan_jobs SET status = ?, error = ?, claimed_at = NULL, finished_at = ?, spend_reserved_usd = ?, spend_cap_reserved_usd = ? WHERE id = ?`,
        end === 'refused' ? ['failed', 'provider_rejected', at + 1, 0, 0, id] : ['done', null, at + 30, 0.2, 0.2, id])
      await db.run('UPDATE trial_reservations SET settled_at = ?, settled_attempt = 1 WHERE job_id = ?', [at + 1, id])
      return id
    }
    await body({ raw, db, search })
  } finally { raw.close() }
}

test('#48 review: after the limit of free searches in a row that were given back today, the next one is refused until tomorrow', async () => {
  await withStore(async ({ db, search }) => {
    assert.equal(RELEASED_ATTEMPTS_PER_DAY, 3)
    for (let i = 0; i < RELEASED_ATTEMPTS_PER_DAY; i++) {
      assert.equal(await trialRefusal(db, user, { env, now: NOW + i * 10 }), null, `search ${i + 1} is admitted`)
      await search(user, NOW + i * 10, 'refused')
    }
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 100 }), 'released_attempts_cap')
    assert.deepEqual(await admitTrialScan(db, user, { env, now: NOW + 100 }), { ok: false, reason: 'released_attempts_cap' })
    // nothing was reserved by the refusal, and nothing of the allowance is used
    assert.equal((await db.get<{ n: number }>('SELECT count(*) AS n FROM trial_reservations WHERE tenant_id = ?', [user.id]))?.n, RELEASED_ATTEMPTS_PER_DAY)
    // per account: another account is not affected
    assert.equal(await trialRefusal(db, other, { env, now: NOW + 100 }), null)
    // the next platform day it is admitted again
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 86_400 }), null)
  })
})

test('#48 review: only searches in a row count: one that ran in between starts the count again', async () => {
  await withStore(async ({ db, search }) => {
    await search(user, NOW, 'refused'); await search(user, NOW + 10, 'refused')
    await search(user, NOW + 20, 'found')
    await search(user, NOW + 60, 'refused'); await search(user, NOW + 70, 'refused')
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 100 }), null, 'two in a row after a search that ran')
  })
  await withStore(async ({ db, search }) => {
    // yesterday's refusals do not count toward today
    for (let i = 0; i < 3; i++) await search(user, NOW - 86_400 + i * 10, 'refused')
    assert.equal(await trialRefusal(db, user, { env, now: NOW }), null)
    await search(user, NOW, 'refused'); await search(user, NOW + 10, 'refused')
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 20 }), null)
    await search(user, NOW + 20, 'refused')
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 30 }), 'released_attempts_cap')
  })
})

// Second review: a search still queued or running (or a reservation not yet linked to a search) is neither a break in the row nor
// part of it. Counting it as a break let overlapping searches step past the limit.
test('#48 second review: three given back and one still in flight: the next start is refused', async () => {
  await withStore(async ({ db, search }) => {
    for (let i = 0; i < 3; i++) await search(user, NOW + i * 10, 'refused')
    // admitted while the count was still two, in a second tab; it is still running
    await db.run("UPDATE scan_jobs SET created_at = created_at WHERE user_id = ?", [user.id])
    const a = await db.run('INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at) SELECT ?, tenant_id, NULL, reserve_usd, day, ? FROM trial_reservations WHERE tenant_id = ? LIMIT 1', ['unlinked-fixture', NOW + 40, user.id])
    assert.equal(a.changes, 1)
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 50 }), 'released_attempts_cap', 'an unlinked reservation does not reset the count')
  })
  await withStore(async ({ db, search }) => {
    await search(user, NOW, 'refused'); await search(user, NOW + 10, 'refused')
    await search(user, NOW + 20, 'running')
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 30 }), null, 'two given back and one running: still admitted')
    await search(user, NOW + 30, 'refused')
    assert.equal(await trialRefusal(db, user, { env, now: NOW + 40 }), 'released_attempts_cap', 'three given back around a running one')
  })
})

test('#48 review: the refusal is said in plain words with when to come back and who to ask', () => {
  const text = TRIAL_REFUSAL_COPY.released_attempts_cap.text
  assert.equal(text, 'Several searches in a row could not run today, so free searches are paused on this account until tomorrow. Nothing was used from your allowance. Try again tomorrow, or contact us if it keeps happening.')
  assert.equal(TRIAL_REFUSAL_COPY.released_attempts_cap.next, 'tomorrow')
  const shown = trialCopy({ funded: true, remaining: 3, cap: 3, blocked: 'released_attempts_cap' } as never)
  assert.equal(shown.state, 'throttled')
  assert.ok(shown.text.startsWith(text))
  assert.doesNotMatch(text, /provider|billed|reserve|accounting/i)
})
