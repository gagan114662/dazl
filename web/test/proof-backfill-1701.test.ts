import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { sqliteDb, type Db } from '../lib/db/client.ts'
import type { fetchPublicHtml } from '../lib/net/public-fetch.ts'
import { SqliteQueue } from '../lib/queue/sqlite.ts'
import { migrateScan } from '../lib/scan/store.ts'

test('#1701 a workspace recheck rejects dead proof, sends refused pages to review, only counts unnamed leads, and repeats safely', async () => {
  const { recheckDiscoveryProof, PROOF_GONE_REASON } = await import('../lib/proof-backfill.ts')
  assert.match(PROOF_GONE_REASON, /^Rejected: /, 'the Leads page prints a reason that starts "Rejected" (leads-client.tsx isRejection)')
  const dir = mkdtempSync(join(tmpdir(), 'proof-backfill-'))
  const path = join(dir, 'store.sqlite')
  const raw = new Database(path)
  try {
    migrateScan(raw)
    migrateConnectors(raw)
    raw.exec(`INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location)
      VALUES ('old-scan', 'workspace', 'running', 'Example', 'Retail', 'US'),
             ('other-scan', 'other-workspace', 'running', 'Other', 'Retail', 'US')`)
    const insert = raw.prepare(`INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, source_kind, confidence)
      VALUES (?, ?, ?, 'Example Outfitters', 'opening a new store', ?, 'discover', 80)`)
    for (const id of ['dead', 'live', 'blocked', 'unnamed', 'throttled', 'enriched', 'soft-dead', 'blocked-unnamed', 'confirmed-dead', 'long-live', 'down', 'thrown']) {
      insert.run(id, 'old-scan', ['unnamed', 'enriched', 'blocked-unnamed'].includes(id) ? '' : 'Avery Lane', `https://retail.example/${id}`)
    }
    insert.run('untouched', 'other-scan', 'Avery Lane', 'https://retail.example/dead')
    raw.exec("UPDATE scan_jobs SET status = 'done'")
    raw.exec("UPDATE leads SET human_confirmed_at = 10 WHERE id = 'confirmed-dead'")
    raw.exec(`INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, source_url, source_date, retrieved_at)
      VALUES ('person', 'enriched', 'workspace', 'discover', 'person', 'Avery Lane, Owner', 'https://retail.example/team', '2026-11-23', 1)`)
    const seen: string[] = []
    const readPage: typeof fetchPublicHtml = async url => {
      const id = new URL(url).pathname.slice(1)
      seen.push(id)
      if (id === 'dead') return { error: 'blocked', status: 404 }
      if (id === 'confirmed-dead') return { error: 'blocked', status: 410 }
      if (id === 'down') return { error: 'blocked', status: 503 }
      if (id === 'thrown') throw new Error('socket hang up')
      // a long live page that mentions a removed listing near the top: not a dead page
      if (id === 'long-live') return { html: `<p>This listing has been removed from our summer range.</p><p>${'Example Outfitters is opening a new store. '.repeat(60)}</p>`, finalUrl: url, status: 200 }
      if (id === 'blocked' || id === 'blocked-unnamed') return { error: 'blocked', status: 403 }
      if (id === 'throttled') return { error: 'blocked', status: 429 }
      return { html: id === 'soft-dead' ? '<h1>Job not found</h1>' : '<p>Example Outfitters is opening a new store.</p>', finalUrl: url, status: 200 }
    }
    const rows = () => raw.prepare('SELECT id, review_reason, quarantine_reason FROM leads ORDER BY id').all()
    const untouched = rows()
    const db = sqliteDb(raw)
    const options = { tenantId: 'workspace', readPage }
    const readonly = sqliteDb(new Database(path, { readonly: true, fileMustExist: true }))
    let preview
    try {
      preview = await recheckDiscoveryProof(readonly, { ...options, execute: false })
    } finally {
      await readonly.close()
    }
    assert.deepEqual(preview, { checked: 12, quarantined: 2, confirmed_gone: 1, blocked: 2, unnamed: 1 })
    assert.deepEqual(rows(), untouched)
    const applied = await recheckDiscoveryProof(db, { ...options, execute: true })
    assert.deepEqual(applied, preview)
    const after = rows()
    assert.deepEqual(after, [
      { id: 'blocked', review_reason: 'blocked_by_site', quarantine_reason: null },
      { id: 'blocked-unnamed', review_reason: 'blocked_by_site', quarantine_reason: null },
      { id: 'confirmed-dead', review_reason: null, quarantine_reason: null },
      { id: 'dead', review_reason: null, quarantine_reason: PROOF_GONE_REASON },
      { id: 'down', review_reason: null, quarantine_reason: null },
      { id: 'enriched', review_reason: null, quarantine_reason: null },
      { id: 'live', review_reason: null, quarantine_reason: null },
      { id: 'long-live', review_reason: null, quarantine_reason: null },
      { id: 'soft-dead', review_reason: null, quarantine_reason: PROOF_GONE_REASON },
      { id: 'throttled', review_reason: null, quarantine_reason: null },
      { id: 'thrown', review_reason: null, quarantine_reason: null },
      { id: 'unnamed', review_reason: null, quarantine_reason: null },
      { id: 'untouched', review_reason: null, quarantine_reason: null },
    ])
    seen.length = 0
    assert.deepEqual(await recheckDiscoveryProof(db, { ...options, execute: true }), { checked: 10, quarantined: 0, confirmed_gone: 1, blocked: 0, unnamed: 1 })
    assert.equal(seen.includes('dead'), false)
    assert.deepEqual(rows(), after)
    // A later human confirmation clears its proof hold even if the site still blocks an automated check.
    raw.exec("UPDATE leads SET human_confirmed_at = 20, review_reason = NULL WHERE id = 'blocked'")
    const confirmed = rows()
    assert.deepEqual(await recheckDiscoveryProof(db, { ...options, execute: true }), { checked: 10, quarantined: 0, confirmed_gone: 1, blocked: 0, unnamed: 1 })
    assert.deepEqual(rows(), confirmed)
    assert.equal(raw.prepare("SELECT human_confirmed_at FROM leads WHERE id = 'blocked'").pluck().get(), 20)
  } finally {
    raw.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a proof recheck never replaces an existing blocked-by-site hold on an unnamed lead', async () => {
  const { recheckDiscoveryProof } = await import('../lib/proof-backfill.ts')
  const raw = new Database(':memory:')
  try {
    migrateScan(raw)
    migrateConnectors(raw)
    raw.exec(`INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location)
      VALUES ('finished', 'workspace', 'running', 'Example', 'Retail', 'US');
      INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, source_kind, review_reason)
      VALUES ('held', 'finished', '', 'Example Outfitters', 'opening a store', 'https://retail.example/held', 'discover', 'blocked_by_site')`)
    raw.exec("UPDATE scan_jobs SET status = 'done' WHERE id = 'finished'")
    const db = sqliteDb(raw)
    const readPage: typeof fetchPublicHtml = async () => ({ error: 'blocked', status: 403 })
    assert.deepEqual(await recheckDiscoveryProof(db, { tenantId: 'workspace', execute: true, readPage }),
      { checked: 1, quarantined: 0, confirmed_gone: 0, blocked: 0, unnamed: 0 })
    assert.equal(raw.prepare("SELECT review_reason FROM leads WHERE id = 'held'").pluck().get(), 'blocked_by_site')
  } finally { raw.close() }
})

// #1701 asked for the saved-proof recheck to repeat ("plus a daily job"): the by-hand run of 2026-12-19 held only the pages dead that day.
test('#1701 the scheduler tick rejects a saved lead whose proof page has gone since its scan, in any workspace, and leaves every other read as it is', async () => {
  const { rejectGoneProof, PROOF_GONE_REASON } = await import('../lib/proof-backfill.ts')
  const { AUDIT_DDL } = await import('../lib/audit.ts')
  const { migrateFeedback, releaseLead } = await import('../lib/scan/feedback.ts')
  const raw = new Database(':memory:')
  try {
    migrateScan(raw)
    migrateFeedback(raw)
    raw.exec(AUDIT_DDL)
    new SqliteQueue(raw)
    raw.exec(`INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location)
      VALUES ('done-a', 'workspace-a', 'running', 'Example', 'Retail', 'CA'), ('done-b', 'workspace-b', 'running', 'Other', 'Retail', 'CA'),
             ('still-running', 'workspace-a', 'running', 'Example', 'Retail', 'CA')`)
    const insert = raw.prepare(`INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, source_kind, confidence)
      VALUES (?, ?, 'Avery Lane', 'Example Outfitters', 'hiring a store manager for its new location', ?, ?, 80)`)
    for (const id of ['dead', 'soft-dead', 'live', 'refused', 'down', 'thrown', 'confirmed-dead', 'moved']) insert.run(id, 'done-a', `https://jobs.example/${id}`, 'discover')
    insert.run('other-dead', 'done-b', 'https://jobs.example/other-dead', 'discover')
    insert.run('running-dead', 'still-running', 'https://jobs.example/running-dead', 'discover')
    insert.run('scan-dead', 'done-a', 'https://jobs.example/scan-dead', 'scan')
    raw.exec("UPDATE scan_jobs SET status = 'done' WHERE id IN ('done-a', 'done-b')")
    raw.exec("UPDATE leads SET human_confirmed_at = 10 WHERE id = 'confirmed-dead'")
    const seen: string[] = []
    let reading = 0
    let mostAtOnce = 0
    const readPage: typeof fetchPublicHtml = async url => {
      const id = new URL(url).pathname.slice(1)
      seen.push(id)
      mostAtOnce = Math.max(mostAtOnce, ++reading)
      try {
        await Promise.resolve()
        // the lead's proof changes while its old page is being read: the old page's answer is not about the new proof
        if (id === 'moved') raw.prepare("UPDATE leads SET source_url = 'https://jobs.example/moved-live' WHERE id = 'moved'").run()
        if (['dead', 'other-dead', 'running-dead', 'scan-dead', 'moved'].includes(id)) return { error: 'blocked', status: 404 }
        if (id === 'confirmed-dead') return { error: 'blocked', status: 410 }
        if (id === 'refused') return { error: 'blocked', status: 403 }
        if (id === 'down') return { error: 'blocked', status: 503 }
        if (id === 'thrown') throw new Error('socket hang up')
        return { html: id === 'soft-dead' ? '<h1>This job is no longer available</h1>' : '<p>Example Outfitters is hiring a store manager for its new location.</p>', finalUrl: url, status: 200 }
      } finally { reading-- }
    }
    const rejected = () => raw.prepare('SELECT id FROM leads WHERE quarantine_reason = ? AND quarantined_at IS NOT NULL ORDER BY id').pluck().all(PROOF_GONE_REASON)
    const db = sqliteDb(raw)

    let lost = 0
    await assert.rejects(rejectGoneProof(db, { limit: 100, readPage, atOnce: 1, fence: function* () { lost++; throw new Error('lease lost') } }), /lease lost/)
    assert.equal(lost, 1)
    assert.deepEqual(rejected(), [], 'a tick that lost its lease writes nothing')
    raw.prepare("UPDATE leads SET source_url = 'https://jobs.example/moved' WHERE id = 'moved'").run()

    // the second gone lead's write fails after the first one committed: the tick still reports the one it rejected
    const tally = { rejected: 0 }
    let writes = 0
    const movedLive: typeof fetchPublicHtml = async url => url.endsWith('/moved') ? { html: '<p>Example Outfitters is hiring.</p>', finalUrl: url, status: 200 } : readPage(url)
    await assert.rejects(rejectGoneProof(db, { limit: 100, readPage: movedLive, tally, atOnce: 1, fence: function* () { if (++writes === 2) throw new Error('disk I/O error') } }), /disk I\/O error/)
    assert.deepEqual([tally.rejected, rejected().length], [1, 1])
    raw.prepare('UPDATE leads SET quarantined_at = NULL, quarantine_reason = NULL WHERE quarantine_reason = ?').run(PROOF_GONE_REASON)

    seen.length = 0
    assert.equal(await rejectGoneProof(db, { limit: 2, readPage }), rejected().length)
    assert.equal(seen.length, 2, 'one tick reads at most its limit')

    seen.length = 0
    mostAtOnce = 0
    await rejectGoneProof(db, { limit: 100, readPage, atOnce: 3 })
    assert.deepEqual(rejected(), ['dead', 'other-dead', 'soft-dead'])
    assert.equal(mostAtOnce, 3, 'pages are read a few at a time')
    assert.deepEqual(seen.filter(id => ['confirmed-dead', 'running-dead', 'scan-dead'].includes(id)), [], 'a confirmed lead, a running scan and a non-discovery lead are never read')
    assert.deepEqual(raw.prepare("SELECT review_reason, quarantined_at FROM leads WHERE id = 'refused'").get(), { review_reason: null, quarantined_at: null })
    assert.deepEqual(raw.prepare("SELECT source_url, quarantined_at FROM leads WHERE id = 'moved'").get(), { source_url: 'https://jobs.example/moved-live', quarantined_at: null })

    // Undo on the card: the quarantine route's DELETE releases the lead and records 'pipeline.released' (app/api/leads/[lead]/quarantine/route.ts)
    assert.equal((await releaseLead(db, 'workspace-a', 'dead', Date.now(), { actorId: 'workspace-a', correlationId: 'undo-request' })).status, 'released')
    assert.deepEqual(raw.prepare("SELECT action, resource_id, correlation_id FROM audit_events WHERE tenant_id = 'workspace-a' AND action = 'pipeline.released'").get(),
      { action: 'pipeline.released', resource_id: 'dead', correlation_id: 'undo-request' }, 'Undo returns only after its durable marker committed')
    seen.length = 0
    assert.equal(await rejectGoneProof(db, { limit: 100, readPage }), 0)
    assert.equal(seen.includes('dead'), true, 'the released lead was read again and its page is still gone')
    assert.deepEqual(rejected(), ['other-dead', 'soft-dead'], 'a lead a person put back stays put back')
  } finally { raw.close() }
})



test('#1701 a PostgreSQL serialization conflict between recheck and Undo leaves the released lead unchanged', async () => {
  const { rejectGoneProof } = await import('../lib/proof-backfill.ts')
  const isolations: (string | undefined)[] = []
  const pgConflict: Db = {
    kind: 'pg',
    all: async <T>() => [{ id: 'released', source_url: 'https://jobs.example/gone', tenant_id: 'workspace', seq: '1' }] as T[],
    get: async <T>() => undefined as T | undefined,
    run: async () => ({ changes: 0 }),
    async tx(_body, requested) {
      isolations.push(requested)
      if (requested !== 'serializable') return undefined as never
      throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' })
    },
    close: async () => {},
  }
  const readPage: typeof fetchPublicHtml = async () => ({ error: 'blocked', status: 404 })
  assert.equal(await rejectGoneProof(pgConflict, { limit: 1, readPage, atOnce: 1 }), 0)
  assert.deepEqual(isolations, ['serializable'], 'the rejection is decided serializable; the lead stays unread, so the read position is not moved past it')
})

// Live check on production, December 23: 35 saved leads whose proof page answered 404 or 410 were still shown, because each tick
// picked the pages it read at random, so many pages were never reached.
test('#1701 the tick reads the saved proof pages that have waited longest first: every page is read before any page is read twice', async () => {
  const { rejectGoneProof } = await import('../lib/proof-backfill.ts')
  const { AUDIT_DDL } = await import('../lib/audit.ts')
  const raw = new Database(':memory:')
  try {
    migrateScan(raw)
    raw.exec(AUDIT_DDL)
    new SqliteQueue(raw)
    raw.exec(`INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location)
      VALUES ('done-a', 'workspace-a', 'running', 'Example', 'Retail', 'CA'), ('done-b', 'workspace-b', 'running', 'Other', 'Retail', 'CA'),
             ('later', 'workspace-a', 'running', 'Example', 'Retail', 'CA')`)
    const insert = raw.prepare(`INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, source_kind, confidence)
      VALUES (?, ?, 'Avery Lane', 'Example Outfitters', 'hiring a store manager for its new location', ?, 'discover', 80)`)
    const save = (id: string, job: string) => insert.run(id, job, `https://jobs.example/${id}`)
    for (const [n, id] of ['page-1', 'page-2', 'page-3', 'page-4', 'page-5', 'page-6', 'page-7'].entries()) save(id, n % 2 ? 'done-b' : 'done-a')
    raw.exec("UPDATE scan_jobs SET status = 'done' WHERE id IN ('done-a', 'done-b')")
    const seen: string[] = []
    const readPage: typeof fetchPublicHtml = async url => {
      seen.push(new URL(url).pathname.slice(1))
      return { html: '<p>Example Outfitters is hiring a store manager for its new location.</p>', finalUrl: url, status: 200 }
    }
    const db = sqliteDb(raw)
    const tick = () => rejectGoneProof(db, { limit: 3, readPage, atOnce: 1 })

    await tick()
    // a scan that finishes after the round began: its lead's page is read in this round, before any page is read a second time
    save('page-8', 'later')
    raw.exec("UPDATE scan_jobs SET status = 'done' WHERE id = 'later'")
    for (let n = 0; n < 4; n++) await tick()
    assert.deepEqual(seen, ['page-1', 'page-2', 'page-3', 'page-4', 'page-5', 'page-6', 'page-7', 'page-8', 'page-1', 'page-2', 'page-3', 'page-4', 'page-5', 'page-6', 'page-7'])

    // the time limit cuts off one read while the pages before and after it answer: the tick moves past the page before it, and the
    // page it cut off is the next tick's first
    seen.length = 0
    const stalled: typeof fetchPublicHtml = url => url.endsWith('/page-1') ? (seen.push('page-1'), new Promise(() => {})) : readPage(url)
    await rejectGoneProof(db, { limit: 3, readPage: stalled, atOnce: 2, budgetMs: 100 })
    await tick()
    assert.deepEqual(seen, ['page-8', 'page-1', 'page-2', 'page-1', 'page-2', 'page-3'])

    // a tick that loses its lease before it records where it stopped: the next tick reads the same pages again
    seen.length = 0
    await assert.rejects(rejectGoneProof(db, { limit: 3, readPage, atOnce: 1, fence: function* () { throw new Error('lease lost') } }), /lease lost/)
    await tick()
    assert.deepEqual(seen, ['page-4', 'page-5', 'page-6', 'page-4', 'page-5', 'page-6'])

    // a tick whose limit is above the number of saved pages reads each page once, starting just after where the last tick stopped
    seen.length = 0
    await rejectGoneProof(db, { limit: 100, readPage, atOnce: 1 })
    assert.deepEqual(seen, ['page-7', 'page-8', 'page-1', 'page-2', 'page-3', 'page-4', 'page-5', 'page-6'])
  } finally { raw.close() }
})

// Ziggy's review of the tick step: twenty slow sites read one after another could hold the tick's lease, which also sends follow-ups, for minutes.
test('#1701 the tick stops reading proof pages at its time limit when sites never answer, and acts on no page that answers after it', { timeout: 10_000 }, async () => {
  const { rejectGoneProof, PROOF_GONE_REASON } = await import('../lib/proof-backfill.ts')
  const { AUDIT_DDL } = await import('../lib/audit.ts')
  const raw = new Database(':memory:')
  try {
    migrateScan(raw)
    raw.exec(AUDIT_DDL)
    new SqliteQueue(raw)
    raw.exec(`INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location) VALUES ('done-a', 'workspace-a', 'running', 'Example', 'Retail', 'CA')`)
    const insert = raw.prepare(`INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, source_kind, confidence)
      VALUES (?, 'done-a', 'Avery Lane', 'Example Outfitters', 'hiring a store manager for its new location', ?, 'discover', 80)`)
    for (const id of ['silent-1', 'silent-2', 'late-dead', 'dead', 'dead-2']) insert.run(id, `https://jobs.example/${id}`)
    raw.exec("UPDATE scan_jobs SET status = 'done' WHERE id = 'done-a'")
    type Answer = Awaited<ReturnType<typeof fetchPublicHtml>>
    const notFound: Answer = { error: 'blocked', status: 404 }
    const seen: string[] = []
    let answerLate = () => {}
    const readPage: typeof fetchPublicHtml = url => {
      const id = new URL(url).pathname.slice(1)
      seen.push(id)
      if (id === 'dead' || id === 'dead-2') return Promise.resolve(notFound)
      if (id === 'late-dead') return new Promise<Answer>(resolve => { answerLate = () => resolve(notFound) })
      return new Promise<Answer>(() => {})
    }
    const rejected = () => raw.prepare('SELECT id FROM leads WHERE quarantine_reason = ? AND quarantined_at IS NOT NULL ORDER BY id').pluck().all(PROOF_GONE_REASON)
    const started = Date.now()
    assert.equal(await rejectGoneProof(sqliteDb(raw), { limit: 100, readPage, atOnce: 5, budgetMs: 200 }), 2, 'two rejections committed by readers at once are both counted')
    assert.ok(Date.now() - started < 5_000, 'the run ends at its time limit, not when the pages answer')
    assert.deepEqual(seen.sort(), ['dead', 'dead-2', 'late-dead', 'silent-1', 'silent-2'])
    assert.deepEqual(rejected(), ['dead', 'dead-2'], 'a page that never answered leaves its lead shown')
    answerLate()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(rejected(), ['dead', 'dead-2'], 'a page that answers after the time limit is not acted on')
  } finally { raw.close() }
})
