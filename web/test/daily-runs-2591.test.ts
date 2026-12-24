// #2591 row 3 (owner decision, 2026-12-23): "Scheduled runs and follow-ups. Done means: fresh leads arrive daily with no
// click; follow-ups stop on a reply", built "off by default until its check passes". DAZL_DAILY_RUNS=1 turns on the
// daily half: a play the person saves repeats every day. The follow-up half (a reply stops the steps still to come) was
// already built; test/smtp-sequences.test.ts and test/sequence-stop-on-reply-bounce.test.ts own it.
// Synthetic accounts and rows only; no network, no provider, no paid call: the scheduler only QUEUES jobs here.
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { bothEngines } from './helpers/engines.ts'
import type { Db } from '../lib/db/client.ts'
import { setDb, sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createWatch, listWatches, runDueWatches, watchAction } from '../lib/watch.ts'
import { runPlayNow } from '../lib/play-now.ts'
import { savedPlays } from '../lib/saved-plays.ts'
import { playPace, skipNoticeLine } from '../lib/play-card.ts'
import { sendPlayRunMails } from '../lib/play-mail.ts'
import { utcDayStart } from '../lib/play-cadence.ts'
import { setScanDb, setUser, trapScanDb } from './helpers/tenant-route-db.ts'

register('./helpers/tenant-route-loader.mjs', import.meta.url)
const { GET: listRoute } = await import('../app/api/watch/route.ts')

const H = 3600, DAY = 86400, WEEK = 7 * DAY
// The plays are saved by createWatch, whose created_at is the store's own clock: every scheduled time here is after it.
const D0 = utcDayStart(Math.floor(Date.now() / 1000)) + DAY
const A = 'a'.repeat(32)
const ICP = JSON.stringify({ summary: 'Dental practices', who: ['Practice manager'], industries: ['Dental'], sizes: [], where: ['Leeds, UK'], signals: ['Hiring a practice manager'], exclude: [] })
const Q = 'Dental practices in Leeds hiring a practice manager'
const ON: Record<string, string | undefined> = { DAZL_DAILY_RUNS: '1' }
let n = 0
const id24 = () => (++n).toString(16).padStart(24, '0')

// createWatch, listWatches, watchAction and the mail read the switch from the process, as the app does; the scheduler
// calls in these tests are given the same value.
async function withDaily(value: string | undefined, body: () => Promise<void>) {
  const before = process.env.DAZL_DAILY_RUNS
  if (value === undefined) delete process.env.DAZL_DAILY_RUNS
  else process.env.DAZL_DAILY_RUNS = value
  try { await body() } finally {
    if (before === undefined) delete process.env.DAZL_DAILY_RUNS
    else process.env.DAZL_DAILY_RUNS = before
  }
}
async function account(db: Db, id: string, email: string) {
  await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')", [id, email])
  await db.run('UPDATE users SET email_verified_at = ? WHERE id = ?', [D0 - 10 * DAY, id])
  await db.run("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, '', 'personal', ?, ?)", [id, id, D0 - 10 * DAY])
  await db.run("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at) VALUES (?, 'anthropic', 'x', '1234', 1)", [id])
}
const watch = (db: Db, id: string) => db.get<{ next_run_at: number; last_run_at: number | null }>('SELECT next_run_at, last_run_at FROM watches WHERE id = ?', [id])
const jobsAt = (db: Db, at: number) => db.all<{ id: string; watch_id: string }>('SELECT id, watch_id FROM scan_jobs WHERE user_id = ? AND created_at = ?', [A, at])
async function finishJob(db: Db, id: string, at: number, company?: string) {
  await db.run("UPDATE scan_jobs SET status = 'running' WHERE id = ?", [id])
  if (company) await db.run("INSERT INTO leads (id, scan_job_id, company, company_domain, signal, source_url, score, watch_new) VALUES (?, ?, ?, NULL, 'hiring', 'https://n.example/a', 50, 1)", [id24(), id, company])
  await db.run("UPDATE scan_jobs SET status = 'done', finished_at = ? WHERE id = ?", [at, id])
}

test('#2591 row 3: daily runs stay off unless DAZL_DAILY_RUNS is exactly 1, and a saved play repeats weekly', async t => {
  for (const value of [undefined, '', '0', 'true', 'TRUE', 'yes', 'on', '01', ' 1', '1 ', '1\n']) {
    await t.test(`DAZL_DAILY_RUNS=${JSON.stringify(value)}`, t => withDaily(value, async () => {
      const raw = new Database(':memory:'); t.after(() => raw.close())
      migrateAllSqlite(raw)
      const db = sqliteDb(raw)
      await account(db, A, 'a@a.example')
      const w = (await createWatch(db, A, Q, ICP, null, D0)).watch!
      assert.equal(Number(w.next_run_at), D0 + WEEK)
      assert.equal((await listWatches(db, A))[0].interval_s, WEEK)
      assert.deepEqual(await runDueWatches(db, { now: D0 + WEEK, env: { DAZL_DAILY_RUNS: value } }), { ran: 1, paused: 0, skipped: 0 })
      assert.equal(Number((await watch(db, w.id))!.next_run_at), D0 + 2 * WEEK)
    }))
  }
})

bothEngines('#2591 row 3: with DAZL_DAILY_RUNS=1 a play the person saves runs every day, with no click after saving it', ({ db }) => withDaily('1', async () => {
    await account(db, A, 'a@a.example')
    const saved = D0 + 9 * H
    const w = (await createWatch(db, A, Q, ICP, null, saved)).watch!
    assert.equal(Number(w.next_run_at), saved + DAY, 'its first run is tomorrow, not next week')
    const [row] = await listWatches(db, A)
    assert.deepEqual([row.auto, row.interval_s], [false, DAY])
    const [p] = savedPlays([row] as never, null, 'UTC', saved + H)
    assert.equal(p.schedule, 'Daily')
    assert.match(playPace({ status: 'done', error: null, created_at: saved - H, query: Q }, [row]).pace, /^Runs every day, next /)
    // three days in a row the scheduler runs it with nobody clicking: one scan a day, each next run a day later
    for (const d of [1, 2, 3]) {
      const at = saved + d * DAY
      assert.deepEqual(await runDueWatches(db, { now: at, env: ON }), { ran: 1, paused: 0, skipped: 0 }, `day ${d}`)
      assert.equal(Number((await watch(db, w.id))!.next_run_at), at + DAY)
      const jobs = await jobsAt(db, at)
      assert.deepEqual(jobs.map(j => j.watch_id), [w.id])
      await finishJob(db, jobs[0].id, at + 300, d === 3 ? 'Example company one' : undefined)
    }
    // the run that found a new lead mails the account once, and the mail says the play runs every day
    assert.equal(await sendPlayRunMails(db, { now: saved + 3 * DAY + H }), 1)
    const mail = await db.get<{ body: string }>('SELECT body FROM system_mail_outbox WHERE user_id = ?', [A])
    assert.match(mail!.body, /This play runs again every day\./)
    // paused, it does not run; resumed, its next run is a day out
    assert.equal(await watchAction(db, A, w.id, 'pause'), true)
    assert.deepEqual(await runDueWatches(db, { now: saved + 5 * DAY, env: ON }), { ran: 0, paused: 0, skipped: 0 })
    const resumed = saved + 5 * DAY + 10 * 60
    assert.equal(await watchAction(db, A, w.id, 'resume', resumed), true)
    assert.equal(Number((await watch(db, w.id))!.next_run_at), resumed + DAY)
    // Find leads now runs it at once and puts the next scheduled run a day after the click
    const click = resumed + 2 * H
    const r = await runPlayNow(db, A, 'watch', w.id, click, ON)
    assert.ok('job_id' in r, JSON.stringify(r))
    assert.equal(r.next_run_at, click + DAY)
}))

bothEngines('#2591 row 3: on the free plan, daily plays share the one search a day and take turns, so none waits for ever', ({ db }) => withDaily('1', async () => {
    await account(db, A, 'a@a.example')
    const queries = ['Dental practices in Leeds hiring a practice manager', 'Roofing contractors in Ohio adding a second crew', 'Accounting firms in Austin opening a new office']
    const plays: string[] = []
    for (const [i, q] of queries.entries()) plays.push((await createWatch(db, A, q, ICP, null, D0 + (8 + i) * H)).watch!.id)
    // a fourth play would go past the limit; the refusal names the plays as daily
    assert.deepEqual(await createWatch(db, A, 'Bakeries in Leeds opening a second shop', ICP, null, D0 + 11 * H), { error: 'You already have 3 active daily plays. Pause or delete one first.', code: 'watch_limit' })
    // six days of hourly scheduler ticks; every run it queues finishes five minutes later
    for (let at = D0 + DAY; at < D0 + 7 * DAY; at += H) {
      await runDueWatches(db, { now: at, env: ON })
      for (const j of await jobsAt(db, at)) await finishJob(db, j.id, at + 300)
    }
    const runs = await db.all<{ watch_id: string; created_at: number }>('SELECT watch_id, created_at FROM scan_jobs WHERE user_id = ? ORDER BY created_at', [A])
    const perDay = [1, 2, 3, 4, 5, 6].map(d => runs.filter(r => utcDayStart(Number(r.created_at)) === D0 + d * DAY).length)
    assert.deepEqual(perDay, [1, 1, 1, 1, 1, 1], 'one search on each UTC day')
    assert.deepEqual(plays.map(id => runs.filter(r => r.watch_id === id).length), [2, 2, 2], 'each play ran on two of the six days')
    // the two plays that gave way today say so on Plays and on Home
    const rows = await listWatches(db, A)
    assert.equal(rows.filter(r => r.skipped).length, 2)
    assert.match(skipNoticeLine(rows, 'UTC') ?? '', /^Your daily play ".+" skipped its search due .+: the free plan runs 1 search a day and another search had already run that day\. Next search /)
}))

test('#2591 row 3: GET /api/watch says how often a newly saved play repeats, so the Leads button names it', async t => {
  const raw = new Database(':memory:')
  t.after(() => { trapScanDb(); setDb(null); setUser(null); raw.close() })
  migrateAllSqlite(raw)
  setScanDb(raw)
  await account(sqliteDb(raw), A, 'a@a.example')
  setUser({ id: A, business_name: 'b' })
  for (const [value, every] of [[undefined, WEEK], ['1', DAY]] as const) await withDaily(value, async () => {
    const res = await listRoute()
    assert.equal(res.status, 200)
    assert.equal((await res.json() as { saved_play_interval_s?: number }).saved_play_interval_s, every)
  })
})
