// #1396: the news source's request spacing lived in one process's memory (`let last`), so a second process doubled the
// request rate and a restart forgot the last request. With a store passed, the spacing is one shared turn per source:
// one request at a time across every process, the gap counted from the end of the previous request, kept across a
// restart. Without a store, and for one process, nothing changes.
// Two "processes" here are two instances of the module (separate module state) on two handles of one store file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migratePlatform } from '../lib/db/platform-tables.ts'
import { tryLease } from '../lib/shared/lease.ts'
import { newsSearch, resetNewsQueue } from '../lib/search/news.ts'

type News = typeof import('../lib/search/news.ts')
const secondInstance = '../lib/search/news.ts?process=b'
const GAP = 5_100
const body = JSON.stringify({ articles: [{ url: 'https://news.example.com/a', title: 'A', seendate: '20261021T061500Z' }] })

// One clock for every "process" (they share a host): sleeping moves it and lets the other side run.
function world(start = 1_800_000_000_000) {
  let t = start
  return {
    now: () => t,
    sleep: async (ms: number) => { t += ms; await new Promise<void>(r => setImmediate(r)) },
  }
}
function store() {
  const dir = mkdtempSync(path.join(tmpdir(), 'dazl-news-1396-'))
  const file = path.join(dir, 'app.db')
  const handles: Database.Database[] = []
  const open = () => {
    const raw = new Database(file)
    raw.pragma('journal_mode = WAL'); raw.pragma('busy_timeout = 5000')
    migratePlatform(raw)
    handles.push(raw)
    return sqliteDb(raw)
  }
  return { open, done: () => { for (const h of handles) if (h.open) h.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('two processes: requests to the news source never overlap and stay one gap apart', async () => {
  const s = store(), w = world()
  try {
    const b = await import(secondInstance) as News
    resetNewsQueue(); b.resetNewsQueue()
    const calls: { who: string; start: number; end: number }[] = []
    const http = (who: string) => async () => {
      const start = w.now()
      await w.sleep(300) // the request takes time
      calls.push({ who, start, end: w.now() })
      return { status: 200, body }
    }
    const o = { gapMs: GAP, sleep: w.sleep, clock: w.now }
    const [ra, rb] = await Promise.all([
      newsSearch(http('a'), ['q1', 'q2', 'q3'], 'en', { ...o, store: s.open() }),
      b.newsSearch(http('b'), ['q4', 'q5', 'q6'], 'en', { ...o, store: s.open() }),
    ])
    assert.equal(ra.failed + rb.failed, 0)
    assert.equal(calls.length, 6)
    assert.ok(calls.some(c => c.who === 'a') && calls.some(c => c.who === 'b'))
    calls.sort((x, y) => x.start - y.start)
    for (let i = 1; i < calls.length; i++) {
      assert.ok(calls[i].start - calls[i - 1].end >= GAP, `request ${i} (${calls[i].who}) started ${calls[i].start - calls[i - 1].end} ms after the previous one ended`)
    }
  } finally { resetNewsQueue(); s.done() }
})

test('restart between two calls: the new process waits out what is left of the gap', async () => {
  const s = store(), w = world()
  try {
    resetNewsQueue()
    const http = async () => ({ status: 200, body })
    const first = s.open()
    await newsSearch(http, ['q1'], 'en', { gapMs: GAP, sleep: w.sleep, clock: w.now, store: first })
    await first.close()
    resetNewsQueue() // a restart: the module's own memory of the last request is gone
    await w.sleep(1_000)
    const before = w.now()
    let sentAt = 0
    const r = await newsSearch(async () => { sentAt = w.now(); return { status: 200, body } }, ['q2'], 'en', { gapMs: GAP, sleep: w.sleep, clock: w.now, store: s.open() })
    assert.equal(r.hits.length, 1)
    assert.ok(sentAt - before >= GAP - 1_000, `sent ${sentAt - before} ms after the restart; ${GAP - 1_000} ms of the gap were left`)
    assert.ok(sentAt - before <= GAP + 1_000, 'and no longer than the gap plus one poll')
  } finally { resetNewsQueue(); s.done() }
})

test('a process that died mid-request frees the source after its hold expires, not before', async () => {
  const s = store(), w = world()
  try {
    resetNewsQueue()
    const dead = s.open()
    // What the dead process left: the turn taken, never finished.
    await newsSearch(async () => { throw new Error('killed') }, [], 'en', { store: dead }) // no queries: nothing taken yet
    const turn = (await dead.get<{ name: string }>('SELECT name FROM app_leases'))
    assert.equal(turn, undefined)
    let dieAt = 0
    const hung = newsSearch(() => { dieAt = w.now(); return new Promise(() => {}) }, ['q1'], 'en', { gapMs: GAP, sleep: w.sleep, clock: w.now, store: dead, heartbeat: false })
    void hung
    await new Promise<void>(r => setImmediate(r))
    await new Promise<void>(r => setImmediate(r))
    assert.ok(dieAt > 0, 'the first process is inside its request')
    const b = await import(secondInstance) as News
    b.resetNewsQueue()
    let sentAt = 0
    const r = await b.newsSearch(async () => { sentAt = w.now(); return { status: 200, body } }, ['q2'], 'en', { gapMs: GAP, sleep: w.sleep, clock: w.now, store: s.open() })
    assert.equal(r.hits.length, 1)
    assert.ok(sentAt - dieAt >= b.NEWS_HOLD_MS, `taken over after ${sentAt - dieAt} ms`)
    assert.ok(sentAt - dieAt <= b.NEWS_HOLD_MS + 2_000)
  } finally { resetNewsQueue(); s.done() }
})

test('the wait is bounded: a source held past the bound is not called, and the query counts as failed', async () => {
  const s = store(), w = world()
  try {
    resetNewsQueue()
    const other = s.open()
    const held = await tryLease(other, 'gap:news-gdelt', { ttlMs: 3_600_000, stepBudgetMs: 1_000, heartbeat: false, clock: w.now })
    assert.ok(held)
    let sent = 0
    const before = w.now()
    const r = await newsSearch(async () => { sent++; return { status: 200, body } }, ['q1', 'q2'], 'en',
      { gapMs: GAP, sleep: w.sleep, clock: w.now, store: s.open(), maxWaitMs: 20_000, retryBackoffMs: 0 })
    assert.equal(sent, 0)
    assert.deepEqual([r.attempted, r.failed, r.failure_classes.network, r.gave_up], [1, 1, 1, true])
    assert.ok(w.now() - before <= 2 * 20_000 + 1, `stopped after ${w.now() - before} ms (one query and its one retry, 20 s each)`)
  } finally { resetNewsQueue(); s.done() }
})

test('store unavailable: the request is still sent on this process\'s own spacing, and the fallback is said', async () => {
  const s = store(), w = world()
  const orig = console.error
  const logged: string[] = []
  console.error = (...a: unknown[]) => { logged.push(a.map(String).join(' ')) }
  try {
    resetNewsQueue()
    const broken = s.open()
    await broken.close()
    const waits: number[] = []
    const r = await newsSearch(async () => ({ status: 200, body }), ['q1', 'q2'], 'en', { gapMs: GAP, sleep: async ms => { waits.push(ms); await w.sleep(ms) }, clock: w.now, store: broken })
    assert.deepEqual([r.attempted, r.failed], [2, 0])
    assert.deepEqual(waits, [GAP])
    assert.equal(logged.filter(l => l.includes('shared spacing store unavailable')).length, 2)
  } finally { console.error = orig; resetNewsQueue(); s.done() }
})

test('one process, with or without a store: same spacing as before (gap from the end of the previous request)', async () => {
  for (const withStore of [false, true]) {
    const s = store(), w = world()
    try {
      resetNewsQueue()
      const waits: number[] = []
      const starts: number[] = [], ends: number[] = []
      const http = async () => { starts.push(w.now()); await w.sleep(250); ends.push(w.now()); return { status: 200, body } }
      const r = await newsSearch(http, ['a', 'b', 'c'], 'en', { gapMs: GAP, sleep: async ms => { waits.push(ms); await w.sleep(ms) }, clock: w.now, ...(withStore ? { store: s.open() } : {}) })
      assert.equal(r.attempted, 3)
      assert.deepEqual(waits.filter(ms => ms !== 250), [GAP, GAP], `store=${withStore}`)
      assert.deepEqual([starts[1] - ends[0], starts[2] - ends[1]], [GAP, GAP], `store=${withStore}`)
    } finally { resetNewsQueue(); s.done() }
  }
})

test('the stored name of the news turn carries no tenant, lead or query text', async () => {
  const s = store(), w = world()
  try {
    resetNewsQueue()
    const db = s.open()
    await newsSearch(async () => ({ status: 200, body }), ['"Example Roofing" hiring'], 'en', { gapMs: GAP, sleep: w.sleep, clock: w.now, store: db })
    const rows = await db.all<{ name: string; owner: string }>('SELECT name, owner FROM app_leases')
    assert.deepEqual(rows.map(r => r.name), ['gap:news-gdelt'])
    assert.doesNotMatch(JSON.stringify(rows), /Example|Roofing|hiring/)
  } finally { resetNewsQueue(); s.done() }
})
