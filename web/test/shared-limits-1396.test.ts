// #1396: limits shared by every process (lib/shared/limits.ts) and the scan slots moved onto them
// (lib/scan/run-slots.ts). "Two processes" are two independent handles on one store file, and for the scan slots a
// real second process (test/helpers/scan-slot-child.mts), because a process's own slot counter is per process.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import type { Db } from '../lib/db/client.ts'
import { migratePlatform } from '../lib/db/platform-tables.ts'
import { holdSlot, limitName, limitStore, takeTurn } from '../lib/shared/limits.ts'
import { holdScanSlot, slotAvailable, maxConcurrent, SCAN_SLOTS, SCAN_SLOT_TTL_MS } from '../lib/scan/run-slots.ts'
import { newsSearch, resetNewsQueue } from '../lib/search/news.ts'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import type { Provider } from '../lib/llm/provider.ts'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { kickRunner, newsSpacingStore } from '../lib/scan/runner.ts'
import { kickQueueRunner } from '../lib/scan/queue-runner.ts'
import { bothEngines } from './helpers/engines.ts'

function world(start = 1_800_000_000_000) {
  let t = start
  const slept: number[] = []
  return {
    now: () => t, slept,
    sleep: async (ms: number) => { slept.push(ms); t += ms; await new Promise<void>(r => setImmediate(r)) },
    advance: (ms: number) => { t += ms },
  }
}
function storeFile() {
  const dir = mkdtempSync(path.join(tmpdir(), 'dazl-limits-1396-'))
  const file = path.join(dir, 'app.db')
  const handles: Database.Database[] = []
  const openRaw = () => {
    const raw = new Database(file)
    raw.pragma('journal_mode = WAL'); raw.pragma('busy_timeout = 5000')
    handles.push(raw)
    return raw
  }
  const open = (): Db => { const raw = openRaw(); migratePlatform(raw); return sqliteDb(raw) }
  return { file, open, openRaw, done: () => { for (const h of handles) if (h.open) h.close(); rmSync(dir, { recursive: true, force: true }) } }
}
const KEY = { scope: 'test-source' }

// ---- takeTurn: at most one call per interval per key ----

bothEngines('#1396 turn: one holder at a time; the next turn starts no sooner than the gap after the previous one ended', async ({ db }) => {
  const w = world()
  const o = { holdMs: 30_000, maxWaitMs: 60_000, clock: w.now, sleep: w.sleep, heartbeat: false }
  const first = await takeTurn(db, KEY, o)
  assert.ok(first)
  assert.equal(await takeTurn(db, KEY, { ...o, maxWaitMs: 0 }), null, 'held: a second caller that will not wait gets nothing')
  assert.ok(await takeTurn(db, { scope: 'other-source' }, { ...o, maxWaitMs: 0 }), 'keys are independent')
  w.advance(400) // the call took 400 ms
  const ended = w.now()
  await first.finish(5_100)
  assert.equal(await takeTurn(db, KEY, { ...o, maxWaitMs: 5_099 }), null, 'one ms short of the gap is not enough')
  assert.ok(w.now() - ended <= 5_099)
  const next = await takeTurn(db, KEY, o)
  assert.ok(next)
  assert.ok(w.now() - ended >= 5_100, `next turn ${w.now() - ended} ms after the previous ended`)
  await next.finish(0) // no gap: free at once
  assert.ok(await takeTurn(db, KEY, { ...o, maxWaitMs: 0 }))
})

test('turn: two processes contending for one key never hold it together, and every start is a gap after the last end', async () => {
  const s = storeFile(), w = world()
  try {
    const spans: { who: string; start: number; end: number }[] = []
    let inside = 0, overlap = false
    const worker = async (who: string, db: Db) => {
      for (let i = 0; i < 4; i++) {
        const turn = await takeTurn(db, KEY, { holdMs: 30_000, maxWaitMs: 300_000, clock: w.now, sleep: w.sleep, heartbeat: false })
        assert.ok(turn)
        if (++inside > 1) overlap = true
        const start = w.now()
        await w.sleep(250)
        spans.push({ who, start, end: w.now() })
        inside--
        await turn.finish(2_000)
      }
    }
    await Promise.all([worker('a', s.open()), worker('b', s.open())])
    assert.equal(overlap, false)
    assert.equal(spans.length, 8)
    assert.ok(spans.some(x => x.who === 'a') && spans.some(x => x.who === 'b'))
    spans.sort((x, y) => x.start - y.start)
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i].start - spans[i - 1].end >= 2_000, `turn ${i} began ${spans[i].start - spans[i - 1].end} ms after the last ended`)
  } finally { s.done() }
})

test('turn: a holder that dies frees the key when its hold runs out, not before; a restart keeps the gap', async () => {
  const s = storeFile(), w = world()
  try {
    const dead = s.open()
    const o = { holdMs: 30_000, maxWaitMs: 0, clock: w.now, sleep: w.sleep, heartbeat: false }
    assert.ok(await takeTurn(dead, KEY, o)) // taken, never finished
    await dead.close() // the process is gone
    const other = s.open()
    w.advance(29_999)
    assert.equal(await takeTurn(other, KEY, o), null)
    w.advance(1)
    const turn = await takeTurn(other, KEY, o)
    assert.ok(turn, 'free once the dead holder\'s hold has run out')
    await turn.finish(5_100)
    await other.close() // restart: nothing in memory survives, the gap is in the store
    const restarted = s.open()
    w.advance(5_099)
    assert.equal(await takeTurn(restarted, KEY, o), null)
    w.advance(1)
    assert.ok(await takeTurn(restarted, KEY, o))
  } finally { s.done() }
})

bothEngines('turn: the wait is bounded by time slept, whatever the clock does', async ({ db }) => {
  const w = world()
  assert.ok(await takeTurn(db, KEY, { holdMs: 3_600_000, maxWaitMs: 0, clock: w.now, heartbeat: false }))
  // A clock that never moves (or jumps back) cannot stretch the bound: it is counted in the sleeps asked for.
  const slept: number[] = []
  const got = await takeTurn(db, KEY, { holdMs: 3_600_000, maxWaitMs: 7_500, clock: () => 1_800_000_000_000, sleep: async ms => { slept.push(ms) }, heartbeat: false })
  assert.equal(got, null)
  assert.equal(slept.reduce((a, b) => a + b, 0), 7_500)
  assert.ok(slept.every(ms => ms > 0 && ms <= 1_000))
})

test('turn: a process whose clock is behind waits longer, never shorter; one that is ahead is early by no more than the skew', async () => {
  const s = storeFile(), w = world()
  try {
    const a = s.open(), b = s.open()
    const skew = 3_000
    const turn = await takeTurn(a, KEY, { holdMs: 30_000, maxWaitMs: 0, clock: w.now, heartbeat: false })
    assert.ok(turn)
    await turn.finish(5_100)
    const ended = w.now()
    const behind = { holdMs: 30_000, maxWaitMs: 0, clock: () => w.now() - skew, heartbeat: false }
    w.advance(5_100)
    assert.equal(await takeTurn(b, KEY, behind), null, 'the gap is over on the holder\'s clock, not yet on the slow one')
    w.advance(skew)
    const late = await takeTurn(b, KEY, behind)
    assert.ok(late)
    assert.ok(w.now() - ended >= 5_100)
    const key2 = { scope: 'second-source' }
    const second = await takeTurn(a, key2, { holdMs: 30_000, maxWaitMs: 0, clock: w.now, heartbeat: false })
    assert.ok(second)
    await second.finish(5_100)
    const ahead = { holdMs: 30_000, maxWaitMs: 0, clock: () => w.now() + skew, heartbeat: false }
    w.advance(5_100 - skew - 1)
    assert.equal(await takeTurn(b, key2, ahead), null, 'never earlier than the distance between the two clocks')
    w.advance(1)
    assert.ok(await takeTurn(b, key2, ahead))
  } finally { s.done() }
})

// A call that outlives its own hold (a request slower than holdMs with the renewals failing) ends late. What its late
// finish may and may not do to the row.
bothEngines('turn: a late finish still leaves its gap when nobody took the key over, and changes nothing once someone has', async ({ db }) => {
  const w = world()
  const o = { holdMs: 30_000, maxWaitMs: 0, clock: w.now, sleep: w.sleep, heartbeat: false }
  const expiry = async () => Number((await db.get<{ expires_at: number }>('SELECT expires_at FROM app_leases WHERE name = ?', [limitName('gap', KEY)]))?.expires_at)
  // nobody took it over: the gap counts from the real end of the call
  const slow = await takeTurn(db, KEY, o)
  assert.ok(slow)
  w.advance(45_000) // the hold ran out 15 s ago
  await slow.finish(5_100)
  assert.equal(await expiry(), w.now() + 5_100)
  w.advance(5_099)
  assert.equal(await takeTurn(db, KEY, o), null)
  w.advance(1)
  // taken over meanwhile: the late finish is not the holder any more
  const stale = await takeTurn(db, KEY, o)
  assert.ok(stale)
  w.advance(30_000)
  const current = await takeTurn(db, KEY, o)
  assert.ok(current, 'the expired hold is taken over')
  const theirs = await expiry()
  assert.equal(theirs, w.now() + 30_000)
  w.advance(1_000)
  await stale.finish(5_100) // would end the new holder's turn 23.9 s early
  assert.equal(await expiry(), theirs, 'the new holder\'s turn is untouched')
  await stale.finish(0) // nor may it delete the row
  assert.equal(await expiry(), theirs)
  assert.equal(await takeTurn(db, KEY, o), null, 'still held by the new holder')
  await current.finish(0)
  assert.ok(await takeTurn(db, KEY, o))
})

bothEngines('slots: a holder that lost its slot to a takeover cannot free the new holder\'s slot', async ({ db }) => {
  const w = world()
  const o = { ttlMs: 90_000, clock: w.now, heartbeat: false }
  const stale = await holdSlot(db, KEY, 1, o)
  assert.ok(stale)
  w.advance(90_000)
  const current = await holdSlot(db, KEY, 1, o)
  assert.ok(current, 'the expired slot is taken over')
  await stale.release()
  assert.equal(await holdSlot(db, KEY, 1, o), null, 'the late release freed nothing')
  await current.release()
  assert.ok(await holdSlot(db, KEY, 1, o))
})

// ---- holdSlot: at most N holders per key ----

bothEngines('slots: at most N holders; a release frees one; an expired holder frees its slot; the wait is bounded', async ({ db }) => {
  const w = world()
  const o = { ttlMs: 90_000, clock: w.now, sleep: w.sleep, heartbeat: false }
  const held = [await holdSlot(db, KEY, 3, o), await holdSlot(db, KEY, 3, o), await holdSlot(db, KEY, 3, o)]
  assert.deepEqual(held.map(h => h?.slot), [0, 1, 2])
  assert.equal(await holdSlot(db, KEY, 3, o), null)
  assert.ok(await holdSlot(db, { scope: 'other-source' }, 1, o), 'keys are independent')
  assert.equal(await holdSlot(db, KEY, 0, o), null, 'a limit of none admits nobody')
  await held[1]!.release()
  assert.equal((await holdSlot(db, KEY, 3, o))?.slot, 1)
  // bounded wait: nothing frees up within 4 s
  const before = w.now()
  assert.equal(await holdSlot(db, KEY, 3, { ...o, maxWaitMs: 4_000 }), null)
  assert.equal(w.now() - before, 4_000)
  // a waiter gets the slot a holder gives up meanwhile. Wait for the asynchronous
  // store release before the fake clock resumes so this is deterministic for Postgres too.
  const released = new Promise<void>((resolve, reject) => {
    setImmediate(() => { held[0]!.release().then(resolve, reject) })
  })
  const sleepAfterRelease = async (ms: number) => { await released; await w.sleep(ms) }
  assert.equal((await holdSlot(db, KEY, 3, { ...o, sleep: sleepAfterRelease, maxWaitMs: 4_000 }))?.slot, 0)
  // the holders stop renewing (dead): 90 s after they took their slots, all are free again
  w.advance(90_000)
  assert.deepEqual([(await holdSlot(db, KEY, 3, o))?.slot, (await holdSlot(db, KEY, 3, o))?.slot, (await holdSlot(db, KEY, 3, o))?.slot], [0, 1, 2])
})

test('slots: two processes share one limit', async () => {
  const s = storeFile(), w = world()
  try {
    const a = s.open(), b = s.open()
    const o = { ttlMs: 90_000, clock: w.now, heartbeat: false }
    const got = await Promise.all([holdSlot(a, KEY, 3, o), holdSlot(b, KEY, 3, o), holdSlot(a, KEY, 3, o), holdSlot(b, KEY, 3, o), holdSlot(a, KEY, 3, o)])
    assert.equal(got.filter(Boolean).length, 3)
    assert.deepEqual(got.filter(Boolean).map(h => h!.slot).sort(), [0, 1, 2])
    assert.equal(await holdSlot(b, KEY, 3, o), null)
  } finally { s.done() }
})

test('names: a fixed scope in clear, any subject only as a hash', async () => {
  assert.equal(limitName('gap', { scope: 'news-gdelt' }), 'gap:news-gdelt')
  assert.equal(limitName('slot', { scope: 'scan' }, 2), 'slot:scan:2')
  const tenant = `tenant-${randomBytes(6).toString('hex')}`
  const name = limitName('slot', { scope: 'scan', subject: tenant }, 0)
  assert.match(name, /^slot:scan:[0-9a-f]{32}:0$/)
  assert.ok(!name.includes(tenant))
  assert.equal(name, limitName('slot', { scope: 'scan', subject: tenant }, 0), 'the same subject is the same name in every process')
  assert.throws(() => limitName('gap', { scope: `scan:${tenant}` }), /fixed label/)
  const raw = new Database(':memory:'); migratePlatform(raw)
  const db = sqliteDb(raw)
  await holdSlot(db, { scope: 'scan', subject: tenant }, 1, { ttlMs: 1_000, heartbeat: false })
  assert.doesNotMatch(JSON.stringify(await db.all('SELECT * FROM app_leases')), new RegExp(tenant))
  raw.close()
})

// ---- scan slots (lib/scan/run-slots.ts) ----

const childPath = path.join(import.meta.dirname, 'helpers', 'scan-slot-child.mts')
function heldLine(child: ChildProcess, timeoutMs = 10_000): Promise<string> {
  const stdout = child.stdout
  if (!stdout) return Promise.reject(new Error('slot child has no stdout'))
  return new Promise((resolve, reject) => {
    let out = '', done = false
    const finish = (error?: Error, line?: string) => {
      if (done) return
      done = true
      clearTimeout(timer)
      stdout.off('data', onData); child.off('error', onError); child.off('exit', onExit)
      if (error) reject(error); else resolve(line!)
    }
    const onData = (chunk: Buffer | string) => {
      out += String(chunk)
      const newline = out.indexOf('\n')
      if (newline >= 0) finish(undefined, out.slice(0, newline))
    }
    const onError = (error: Error) => finish(error)
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => finish(new Error(`slot child exited before announcing its slots (code ${code ?? 'none'}, signal ${signal ?? 'none'})`))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new Error(`slot child did not announce its slots within ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()
    stdout.on('data', onData); child.once('error', onError); child.once('exit', onExit)
  })
}
async function otherProcess(file: string, slots: number): Promise<{ child: ChildProcess; held: number }> {
  const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', childPath], { env: { ...process.env, CHILD_SQLITE: file, CHILD_SLOTS: String(slots), SCAN_MAX_CONCURRENT: '3' }, stdio: ['pipe', 'pipe', 'inherit'] })
  const line = await heldLine(child)
  const held = Number(line.match(/held (\d+)/)?.[1])
  if (!Number.isSafeInteger(held)) { child.kill('SIGKILL'); throw new Error(`slot child gave an invalid announcement: ${line.slice(0, 120)}`) }
  return { child, held }
}

test('#1396 child startup fails promptly when it exits before announcing slots', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(17)'], { stdio: ['ignore', 'pipe', 'ignore'] })
  await assert.rejects(heldLine(child, 1_000), /exited before announcing.*code 17/)
})
function withLimit<T>(n: string | undefined, f: () => Promise<T>): Promise<T> {
  const saved = process.env.SCAN_MAX_CONCURRENT
  if (n === undefined) delete process.env.SCAN_MAX_CONCURRENT; else process.env.SCAN_MAX_CONCURRENT = n
  return f().finally(() => { if (saved === undefined) delete process.env.SCAN_MAX_CONCURRENT; else process.env.SCAN_MAX_CONCURRENT = saved })
}

test('#1396 scan concurrency accepts the zero off switch and bounded integers, and rejects unsafe config before fallback', async () => {
  assert.equal(await withLimit(undefined, async () => maxConcurrent()), 3)
  assert.equal(await withLimit('0', async () => maxConcurrent()), 0)
  assert.equal(await withLimit('64', async () => maxConcurrent()), 64)
  for (const invalid of ['-1', '1.5', 'Infinity', 'NaN', '65', '9007199254740992']) {
    await withLimit(invalid, async () => {
      assert.throws(() => maxConcurrent(), /SCAN_MAX_CONCURRENT must be an integer from 0 to 64/)
      const raw = new Database(':memory:')
      const original = console.error, logged: string[] = []
      console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
      try {
        await assert.rejects(holdScanSlot(raw), /SCAN_MAX_CONCURRENT must be an integer from 0 to 64/)
        assert.equal(logged.some(line => line.includes('shared store unavailable')), false, 'bad config is not mislabeled as a store outage')
      } finally { console.error = original; raw.close() }
    })
  }
})

test('#1396 news rechecks ownership after a shared turn wait and immediately before sending', async () => {
  const raw = new Database(':memory:'); migratePlatform(raw)
  const store = sqliteDb(raw), w = world()
  let requests = 0, checks = 0
  const http = (async () => { requests++; return { status: 200, body: JSON.stringify({ articles: [] }) } }) as never
  const opts = { gapMs: 100, sleep: w.sleep, clock: w.now, store, maxWaitMs: 1_000, heartbeat: false }
  try {
    resetNewsQueue()
    await newsSearch(http, ['first'], 'en', { ...opts, beforeRequest: () => { checks++ } })
    resetNewsQueue() // prove the wait below comes from the persisted shared turn, not the process-local queue
    await assert.rejects(
      newsSearch(http, ['stale'], 'en', { ...opts, beforeRequest: () => { checks++; throw new Error('lost scan ownership') } }),
      /lost scan ownership/,
    )
    assert.deepEqual([requests, checks], [1, 2], 'the reclaimed attempt was fenced before its HTTP request')
    assert.ok(w.slept.reduce((sum, ms) => sum + ms, 0) >= 100, 'the ownership check ran after the persisted gap wait')
  } finally { resetNewsQueue(); raw.close() }
})

test('scan slots: one process keeps its limit of 3, and a release frees a slot at once', () => withLimit(undefined, async () => {
  const s = storeFile()
  try {
    const raw = s.openRaw() // no lease table yet: the first hold makes it
    const held = [await holdScanSlot(raw), await holdScanSlot(raw), await holdScanSlot(raw)]
    assert.ok(held.every(Boolean))
    assert.equal(slotAvailable(), false)
    assert.equal(await holdScanSlot(raw), null)
    const once1 = held[0]!(), twice = held[0]!() // released once, however often it is called
    assert.equal(slotAvailable(), true, 'this process\'s own place is free at once')
    await Promise.all([once1, twice])
    const again = await holdScanSlot(raw)
    assert.ok(again)
    assert.equal(await holdScanSlot(raw), null)
    await Promise.all([again, held[1]!, held[2]!].map(r => r()))
    assert.equal(Number((raw.prepare("SELECT count(*) AS n FROM app_leases WHERE name LIKE 'slot:scan:%'").get() as { n: number }).n), 0, 'nothing left held')
  } finally { s.done() }
}))

test('scan slots: a second process\'s scans count; it releasing frees them; it dying frees them after the slot lease runs out', () => withLimit('3', async () => {
  const s = storeFile()
  let other: ChildProcess | undefined
  try {
    const raw = s.openRaw(); migratePlatform(raw)
    const first = await otherProcess(s.file, 2)
    other = first.child
    assert.equal(first.held, 2)
    const mine = await holdScanSlot(raw)
    assert.ok(mine, 'the third slot is free')
    assert.equal(slotAvailable(), true, 'this process runs one scan of its own three')
    assert.equal(await holdScanSlot(raw), null, 'and still may not start another: the other process holds two')
    assert.equal(slotAvailable(), true, 'the refused attempt gave this process\'s own place back')
    // the other process finishes its scans
    first.child.stdin!.write('release\n')
    await once(first.child, 'exit')
    const second = await holdScanSlot(raw), third = await holdScanSlot(raw)
    assert.ok(second && third)
    await Promise.all([second(), third()])
    // a process that is killed while holding two
    const killed = await otherProcess(s.file, 2)
    other = killed.child
    assert.equal(killed.held, 2)
    killed.child.kill('SIGKILL')
    await once(killed.child, 'exit')
    assert.equal(await holdScanSlot(raw), null, 'its slots are still taken right after it died')
    const later = () => Date.now() + SCAN_SLOT_TTL_MS + 1
    const afterExpiry = await holdScanSlot(raw, { clock: later, heartbeat: false })
    assert.ok(afterExpiry, 'and free once their lease has run out')
    await Promise.all([afterExpiry(), mine()])
  } finally { other?.kill('SIGKILL'); s.done() }
}))

test('scan slots: store unavailable falls back to this process\'s own limit, and says so', () => withLimit('2', async () => {
  const raw = new Database(':memory:'); migratePlatform(raw)
  raw.close()
  const orig = console.error
  const logged: string[] = []
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(' ')) }
  try {
    const a = await holdScanSlot(raw), b = await holdScanSlot(raw)
    assert.ok(a && b)
    assert.equal(await holdScanSlot(raw), null)
    await Promise.all([a(), b()])
    assert.equal(logged.filter(l => l.includes('scan slots: shared store unavailable')).length, 2)
  } finally { console.error = orig }
}))

test('limitStore: the caller\'s own handle (lease table made on first use) unless DATABASE_URL names the shared store', async () => {
  const raw = new Database(':memory:')
  const db = await limitStore(raw)
  assert.equal(db.kind, 'sqlite')
  assert.ok(await holdSlot(db, KEY, 1, { ttlMs: 1_000, heartbeat: false }))
  assert.equal(Number((raw.prepare('SELECT count(*) AS n FROM app_leases').get() as { n: number }).n), 1)
  assert.equal(await limitStore(db), db)
  raw.close()
})

test('#1396 news spacing reports a shared-store failure before using the process-local queue', async () => {
  const raw = new Database(':memory:'); migratePlatform(raw); raw.close()
  const original = console.error, logged: string[] = []
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')) }
  try {
    assert.equal(await newsSpacingStore(raw), undefined)
    assert.equal(logged.filter(line => line.includes('news spacing: shared store unavailable')).length, 1)
  } finally { console.error = original }
})

// The runner itself: while another process holds every scan slot, a kick starts nothing; once they are free it runs.
test('runner: a pending scan waits while another process holds every slot, then runs', () => withLimit('3', async () => {
  const s = storeFile()
  const savedCrawl = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '0'
  try {
    const master = randomBytes(32)
    const db = s.openRaw()
    migrateScan(db); migrateKeys(db)
    saveKey(db, 'tenant-a', 'anthropic', `sk-ant-api03-${'A'.repeat(32)}`, master)
    createJob(db, 'tenant-a', { business_name: 'Example Co', industry: 'software', location: 'Exampleville' })
    let ran = 0
    const research = async () => { ran++; return { text: 'Here: []', citedUrls: [] } }
    const providers: Record<'anthropic' | 'openai', Provider> = { anthropic: { research }, openai: { research } }
    const deps = { providers, master, fetchPage: async () => ({ text: 'nothing', title: 't', retrievedAt: 1_700_000_000 }), fetchImpl: async () => new Response('{}', { status: 200 }) }
    const status = () => (db.prepare('SELECT status FROM scan_jobs').get() as { status: string }).status

    const other = s.open()
    const theirs = [await holdSlot(other, SCAN_SLOTS, 3, { ttlMs: SCAN_SLOT_TTL_MS, heartbeat: false }), await holdSlot(other, SCAN_SLOTS, 3, { ttlMs: SCAN_SLOT_TTL_MS, heartbeat: false }), await holdSlot(other, SCAN_SLOTS, 3, { ttlMs: SCAN_SLOT_TTL_MS, heartbeat: false })]
    assert.ok(theirs.every(Boolean))
    await kickRunner(db, deps)
    await new Promise(r => setTimeout(r, 50))
    assert.deepEqual([status(), ran], ['pending', 0], 'nothing claimed, nothing run')
    assert.equal(slotAvailable(), true, 'and this process\'s own counter was given back')

    await theirs[0]!.release()
    await kickRunner(db, deps)
    for (let i = 0; i < 100 && (status() === 'pending' || status() === 'running'); i++) await new Promise(r => setTimeout(r, 50))
    assert.notEqual(status(), 'pending')
    assert.notEqual(status(), 'running')
    assert.ok(ran >= 1, 'the scan ran once a slot was free')
    await new Promise(r => setTimeout(r, 50))
    assert.equal(Number((db.prepare("SELECT count(*) AS n FROM app_leases WHERE name LIKE 'slot:scan:%'").get() as { n: number }).n), 2, 'the runner gave its slot back; the other process still holds two')
  } finally {
    if (savedCrawl === undefined) delete process.env.SITECRAWL_ENABLED; else process.env.SITECRAWL_ENABLED = savedCrawl
    s.done()
  }
}))

// The queue bridge takes its places the same way (lib/scan/queue-runner.ts). The fixture has only the columns the
// bridge and the stand-in executor touch, as in test/queue-runner.test.ts.
test('queue bridge: a queued scan waits while another process holds every slot, then runs; unused places are given back', () => withLimit('3', async () => {
  const s = storeFile()
  try {
    const db = s.openRaw()
    db.exec(`CREATE TABLE scan_jobs (
        id TEXT PRIMARY KEY, user_id TEXT, status TEXT, attempts INTEGER DEFAULT 0,
        created_at INTEGER, claimed_at INTEGER, error TEXT, finished_at INTEGER,
        business_name TEXT, industry TEXT, location TEXT, query TEXT, icp TEXT,
        sources TEXT, funded_by TEXT, watch_id TEXT, csv_domain TEXT);
      CREATE TABLE tenant_llm_keys (tenant_id TEXT, vendor TEXT, created_at INTEGER);
      CREATE TABLE scan_spend_calls (id TEXT PRIMARY KEY, user_id TEXT, scan_job_id TEXT, attempt INTEGER, kind TEXT, reserve_usd REAL, actual_usd REAL, status TEXT, reason TEXT, settled_at INTEGER);`)
    db.prepare("INSERT INTO scan_jobs (id, user_id, status, attempts, created_at, funded_by) VALUES ('j1', 'tenant-a', 'pending', 0, ?, 'trial')").run(Math.floor(Date.now() / 1000))
    let ran = 0
    const executor = async (d: Database.Database, job: { id: string }): Promise<'done'> => { ran++; d.prepare("UPDATE scan_jobs SET status = 'done', claimed_at = NULL WHERE id = ?").run(job.id); return 'done' }
    const status = () => (db.prepare("SELECT status FROM scan_jobs WHERE id = 'j1'").get() as { status: string }).status
    const slotRows = () => Number((db.prepare("SELECT count(*) AS n FROM app_leases WHERE name LIKE 'slot:scan:%'").get() as { n: number }).n)

    const other = s.open()
    const o = { ttlMs: SCAN_SLOT_TTL_MS, heartbeat: false }
    const theirs = [await holdSlot(other, SCAN_SLOTS, 3, o), await holdSlot(other, SCAN_SLOTS, 3, o), await holdSlot(other, SCAN_SLOTS, 3, o)]
    assert.ok(theirs.every(Boolean))
    await kickQueueRunner(db, {}, executor)
    await new Promise(r => setTimeout(r, 25))
    assert.deepEqual([status(), ran], ['pending', 0], 'nothing claimed, nothing run')
    assert.equal(slotAvailable(), true, 'this process\'s own counter was given back')

    await Promise.all(theirs.map(t => t!.release()))
    await kickQueueRunner(db, {}, executor)
    await new Promise(r => setTimeout(r, 25))
    assert.deepEqual([status(), ran], ['done', 1])
    assert.equal(slotRows(), 0, 'the place the scan used and the two the kick did not use are all free again')
    assert.equal(slotAvailable(), true)
  } finally { s.done() }
}))
