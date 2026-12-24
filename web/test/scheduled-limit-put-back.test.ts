// A scheduled search the model provider refused at its start, with proof that nothing ran, is put back to run later. One with any step
// already run, or any call without that proof, never is.
import test from 'node:test'
import assert from 'node:assert/strict'
import { gatewayEnv, scanOf, withEnv, world, type ModelCall } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { scansTodayStep } = await import('../lib/play-cadence.ts')
const { sqliteDb } = await import('../lib/db/client.ts')
const { writeRunReport } = await import('../lib/scan/run-report.ts')
const HOUR = 3600, WEEK = 7 * 24 * HOUR
const now = () => Math.floor(Date.now() / 1000)
const limited = (wait: number | null = 1800) => Response.json({ error: 'provider_rate_limited', ...(wait === null ? {} : { retry_after_s: wait }) }, { status: 429 })
const unproven = () => Response.json({ error: 'completion_unavailable' }, { status: 429 })
type Scan = Awaited<ReturnType<typeof scanOf>>

// One scheduled run, with the schedule already moved on a week, as the scheduler leaves it.
async function run(onModel: (call: ModelCall) => Response | void, o: { kind?: 'watch' | 'monitor' | 'none'; earlier?: { error: string; putBack?: boolean }[]; next?: number; setUp?: (scan: Scan) => void } = {}) {
  const kind = o.kind ?? 'watch', next = o.next ?? now() + WEEK, previous = globalThis.fetch, w = world({ companies: 4, onModel })
  globalThis.fetch = w.fetch as typeof fetch
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', SITECRAWL_ENABLED: '0' }, async () => {
      const scan = await scanOf(w), { db, job } = scan, user = job.user_id
      if (kind === 'watch') {
        db.prepare("INSERT INTO watches (id, user_id, query, icp, next_run_at, last_run_at) VALUES ('p', ?, 'q', '{}', ?, ?)").run(user, next, now())
        db.prepare("UPDATE scan_jobs SET watch_id = 'p' WHERE id = ?").run(job.id)
        job.watch_id = 'p'
      } else if (kind === 'monitor') {
        db.prepare("INSERT INTO monitors (id, user_id, query, interval_hours, next_run_at, created_at) VALUES ('p', ?, 'bakery Oakville', 168, ?, 1)").run(user, next)
        db.prepare("INSERT INTO monitor_runs (id, monitor_id, job_id, ran_at) VALUES ('r', 'p', ?, ?)").run(job.id, now())
      }
      for (const [i, prior] of (o.earlier ?? []).entries()) {
        const at = now() - (i + 1) * HOUR, id = `earlier${i}`, error = prior.error
        db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, error, watch_id, created_at) VALUES (?, ?, 'b', 'i', 'l', ?, ?, ?, ?)")
          .run(id, user, error ? 'failed' : 'done', error || null, kind === 'watch' ? 'p' : null, at)
        if (kind === 'monitor') db.prepare("INSERT INTO monitor_runs (id, monitor_id, job_id, ran_at) VALUES (?, 'p', ?, ?)").run(`r${i}`, id, at)
        if (prior.putBack) assert.equal(writeRunReport(db, id, 0, { stop: { code: error, put_back_at: at } }, {}), true)
      }
      o.setUp?.(scan)
      assert.equal(await runJob(db, job, scan.deps), 'failed')
      const table = kind === 'monitor' ? 'monitors' : 'watches'
      const at = kind === 'none' ? null : (db.prepare(`SELECT next_run_at AS at FROM ${table} WHERE id = 'p'`).get() as { at: number }).at
      return { scan, at, next }
    })
  } finally { globalThis.fetch = previous }
}
const near = (at: number | null, want: number) => assert.ok(at !== null && Math.abs(at - want) <= 60, `${at} is not about ${want}`)

for (const kind of ['watch', 'monitor'] as const) test(`a ${kind} refused at its start runs again when the provider said`, async () => {
  const { scan, at } = await run(() => limited(), { kind })
  assert.equal(scan.row().status, 'failed', 'this run still says what happened')
  near(at, now() + 1800)
})

test('with no time given it runs again in an hour', async () => near((await run(() => limited(null))).at, now() + HOUR))

test('it is never moved later than its own next run', async () => {
  const { at, next } = await run(() => limited(), { next: now() + 600 })
  assert.equal(at, next)
})

test('only three actual consecutive put-backs use the cap; old rate-limit rows do not', async () => {
  const moved = { error: 'provider_rate_limited', putBack: true }
  for (const kind of ['watch', 'monitor'] as const) {
    near((await run(() => limited(), { kind, earlier: [moved, moved] })).at, now() + 1800)
    const capped = await run(() => limited(), { kind, earlier: [moved, moved, moved] })
    assert.equal(capped.at, capped.next)
    near((await run(() => limited(), { kind, earlier: [{ error: '' }, moved, moved, moved] })).at, now() + 1800)
    near((await run(() => limited(), { kind, earlier: [
      { error: 'provider_rate_limited' }, { error: 'provider_rate_limited' }, { error: 'provider_rate_limited' },
    ] })).at, now() + 1800)
  }
})

for (const [name, onModel] of [
  ['a step already run', (c: ModelCall) => { if (c.company === 'Buyer 1 Offices') return limited() }],
  ['no proof', () => unproven()],
  ['one refusal without proof beside a proven one', (c: ModelCall) => c.kind === 'buyer_venues' ? unproven() : limited()],
] as const) test(`control: a search with ${name} is never put back`, async () => {
  const { scan, at, next } = await run(onModel)
  assert.equal(scan.row().error, 'provider_rate_limited')
  assert.equal(at, next)
})

test('control: a step that ran at no cost, or in an earlier attempt, also stops the put-back', async () => {
  for (const attempt of [1, 0]) {
    const { at, next } = await run(() => limited(), { setUp: ({ db, job }) => db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at, settled_at) VALUES ('ran', ?, ?, ?, 'llm.anthropic', 0, 0, 'settled', 1, 1)").run(job.user_id, job.id, attempt) })
    assert.equal(at, next)
  }
})

test('control: a paused play stays paused, and a search nobody scheduled only ends', async () => {
  const paused = await run(() => limited(), { setUp: ({ db }) => db.prepare('UPDATE watches SET active = 0').run() })
  assert.equal(paused.at, paused.next)
  assert.equal((await run(() => limited(), { kind: 'none' })).scan.row().error, 'provider_rate_limited')
})

test('control: the free plan\'s one search a day still counts a refused run', async () => {
  const { scan } = await run(() => limited())
  assert.equal(await sqliteDb(scan.db).tx(t => scansTodayStep(t, scan.job.user_id, now())), 1)
})
