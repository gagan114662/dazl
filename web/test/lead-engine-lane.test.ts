// GetFoolish/dazl-qa#24 at the real runner path (runJob): with the lead engine switched on, a scan's leads come from one engine
// search, its cost is settled against the scan's own reservation, its search id is saved on the scan so a retry never starts a second
// search, and a failure ends with the codes a scan already uses. Switched off (the default), nothing here is reached.
// Every organisation and person is invented; the engine is a scripted fetch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { createQueryJob } from '../lib/scan/store.ts'
import { claimKeyedJob, runJob, type RunDeps } from '../lib/scan/runner.ts'
import type { DiscoverResult } from '../lib/discover/agent.ts'
import { engineCustomer } from '../lib/lead-engine/run.ts'
import { cfg, emailCheck, engine, record, SID, TOKEN, view, viewMeasured, viewNoEstimate, withChecks } from './helpers/lead-engine-fixture.ts'
import { recordedSignalWords, signalProviders } from './helpers/recorded-signal-2084.ts'

const setup = (runBudget?: { max_usd: number }) => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'Dental groups in a city opening a new clinic', seller: 'Clinic fit-out contractor', ...(runBudget ? { runBudget: JSON.stringify(runBudget) } : {}) }) as string
  const job = claimKeyedJob(db, id)!
  return { db, job, id, master }
}
const spendOf = (db: Database.Database, id: string) => (db.prepare("SELECT actual_usd FROM scan_spend_calls WHERE scan_job_id = ? AND status <> 'refused'").all(id) as { actual_usd: number | null }[]).map(s => s.actual_usd)
const heldOf = (db: Database.Database, id: string) => db.prepare("SELECT status, reserve_usd, actual_usd FROM scan_spend_calls WHERE scan_job_id = ? AND status <> 'refused'").all(id) as { status: string; reserve_usd: number; actual_usd: number | null }[]
const jobOf = (db: Database.Database, id: string) => db.prepare('SELECT status, error, attempts, engine_search_id FROM scan_jobs WHERE id = ?').get(id) as { status: string; error: string | null; attempts: number; engine_search_id: string | null }
const leadsOf = (db: Database.Database, id: string) => db.prepare('SELECT company, review_reason FROM leads WHERE scan_job_id = ? ORDER BY company').all(id) as { company: string; review_reason: string | null }[]
const reportOf = (db: Database.Database, id: string) => JSON.parse((db.prepare('SELECT report FROM scan_run_report WHERE job_id = ? ORDER BY attempt DESC LIMIT 1').get(id) as { report: string }).report) as { discover?: { stop: string; cut_short?: string[]; note: string | null; usd: number | null; via?: string } }
const builtIn = (): DiscoverResult => ({ leads: [], seen: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.05 }, stop: 'end_turn', model: 'm', note: null })
// The engine's waits take no time here; the scan's own clock is moved by them when a test passes one.
const on = (e: ReturnType<typeof engine>, over: Partial<RunDeps> = {}): Partial<RunDeps> => ({ discover: true, enrichImpl: null, fetchImpl: e.fetchImpl, leadEngine: cfg, leadEngineSleep: async () => {},
  discoverImpl: async () => { throw new Error('the built-in finder must not run when the engine answers') }, ...over })
const unconfirmed = record({ organisation: 'Southgate Dental', organisation_domain: 'southgate-dental.example.com', unconfirmed_requirements: ['has more than 50 staff'],
  reason: { url: 'https://southgate-dental.example.com/news/new-clinic', quote: 'Southgate Dental will open a new clinic.', date_text: 'March 5, 2026' } })

test('switched off (no engine settings): the built-in finder runs and the engine is never called', async () => {
  const { db, job, id, master } = setup()
  const e = engine({})
  let ran = 0
  const r = await runJob(db, job, { master, discover: true, enrichImpl: null, fetchImpl: e.fetchImpl, leadEngine: null, discoverImpl: async () => { ran++; return builtIn() } })
  assert.equal(r, 'done')
  assert.ok(ran >= 1, 'the built-in finder ran')
  assert.equal(e.calls.length, 0)
  assert.equal(jobOf(db, id).engine_search_id, null)
})

test('switched on: the scan\'s leads come from one engine search, a fully measured cost is settled on the reservation, and unconfirmed leads wait for review', async () => {
  const { db, job, id, master } = setup()
  const e = engine({ views: [viewMeasured({ status: 'running', leads: [] }), viewMeasured({ leads: [record(), unconfirmed] })] })
  const r = await runJob(db, job, { master, ...on(e) })
  assert.equal(r, 'done')
  const j = jobOf(db, id)
  assert.deepEqual([j.status, j.error, j.engine_search_id], ['done', null, SID])
  assert.deepEqual(leadsOf(db, id), [{ company: 'Northfield Dental Group', review_reason: null }, { company: 'Southgate Dental', review_reason: 'source_review_required' }])
  assert.deepEqual(spendOf(db, id), [0.4], 'the engine\'s measured total is what the reservation settles at')
  const start = e.calls[0]
  assert.equal(start.headers['idempotency-key'], id, 'the scan itself is the idempotency key')
  const body = start.body as { customer: string; request: string; want: number }
  assert.equal(body.customer, engineCustomer('T'))
  assert.equal(body.request, 'I sell: Clinic fit-out contractor. I want: Dental groups in a city opening a new clinic.')
  assert.equal(body.want, 5)
  const rep = reportOf(db, id).discover
  assert.equal(rep?.via, 'lead_engine')
  assert.equal(rep?.usd, 0.4)
  assert.equal(rep?.stop, 'end_turn')
})

// Uncertain accounting is handled as the built-in finder's is (hold.settle(null)): the reservation is never settled at the low measured
// figure. On a scan with no limit of its own the leads are kept and the whole reservation stands as its cost; on a scan that set its own
// spending limit the attempt is closed as accounting_uncertain, exactly as lib/scan/native-search-reserve.ts closes the built-in finder's.
test('a condition of the request the engine could not confirm is stored as that, not as words missing from the evidence', async () => {
  const { db, job, id, master } = setup()
  await runJob(db, job, { master, ...on(engine({ views: [view({ leads: [record(), unconfirmed] })] })) })
  const rows = db.prepare("SELECT e.label, e.value FROM lead_enrichments e JOIN leads l ON l.id = e.lead_id WHERE l.scan_job_id = ? AND e.kind = 'claim_lacks'").all(id) as { label: string; value: string }[]
  assert.deepEqual(rows, [{ label: 'Conditions in the request that were not confirmed', value: 'has more than 50 staff' }])
})

test('an address the engine found published is stored on the lead with the page that prints it', async () => {
  const { db, job, id, master } = setup()
  await runJob(db, job, { master, ...on(engine({ views: [view({ leads: [withChecks({ email: emailCheck.published })] })] })) })
  const rows = db.prepare("SELECT e.value, e.source_url FROM lead_enrichments e JOIN leads l ON l.id = e.lead_id WHERE l.scan_job_id = ? AND e.kind = 'email'").all(id) as { value: string; source_url: string }[]
  assert.deepEqual(rows, [{ value: emailCheck.published.address, source_url: emailCheck.published.page }])
})

// Review finding 1: what the engine really sends. Its not_measured list is never empty, so with or without its estimate (a floor,
// in its own words) the reservation is kept whole and no figure is booked as the cost.
for (const [name, answer] of [['with its estimate', view()], ['with no estimate', viewNoEstimate()]] as const) {
  test(`the engine saying part of the cost is not measured, ${name}: the cost is uncertain and the whole reservation stands, never a floor`, async () => {
    const { db, job, id, master } = setup()
    const e = engine({ views: [answer] })
    await runJob(db, job, { master, ...on(e) })
    assert.deepEqual(heldOf(db, id), [{ status: 'kept', reserve_usd: 3, actual_usd: null }], 'kept at the US$3 reserved, not settled at a floor')
    const rep = reportOf(db, id).discover
    assert.equal(rep?.usd, null, 'no figure is reported as the cost')
    assert.equal(rep?.stop, 'accounting_uncertain')
    assert.match(rep?.note ?? '', /at least US\$0\.(65|40)/)
    assert.equal(jobOf(db, id).status, 'done')
    assert.equal(leadsOf(db, id).length, 1)
  })
}
// Review finding 2: on a scan with a spend guard an uncertain cost ends the attempt accounting_uncertain and discards its leads, and
// the engine never returns those leads to that account again. While the engine cannot measure its cost, such a scan is not sent to it.
test('a scan with its own spending limit never goes to the engine: the built-in finder answers it exactly as with the engine switched off', async () => {
  const outcome = async (leadEngine: 'on' | 'off') => {
    const { db, job, id, master } = setup({ max_usd: 3 })
    const e = engine({})
    let ran = 0
    const r = await runJob(db, job, { master, ...on(e, { discoverImpl: async () => { ran++; return builtIn() }, ...(leadEngine === 'off' ? { leadEngine: null } : {}) }) })
    const j = jobOf(db, id)
    return { r, ran, engineCalls: e.calls.length, job: [j.status, j.error, j.attempts, j.engine_search_id], held: heldOf(db, id), leads: leadsOf(db, id), discover: reportOf(db, id).discover }
  }
  const guarded = await outcome('on'), off = await outcome('off')
  assert.equal(guarded.engineCalls, 0, 'the engine is not called at all')
  assert.ok(guarded.ran >= 1, 'the built-in finder ran')
  assert.deepEqual(guarded.job, ['done', null, 1, null])
  assert.equal(guarded.discover?.via, undefined)
  assert.deepEqual(guarded.held.map(h => h.reserve_usd), [1.5], 'the built-in finder\'s own reservation, not the engine\'s')
  assert.deepEqual(guarded, off, 'nothing differs from the engine being switched off')
})
test('a guarded scan that an earlier attempt sent to the engine stops that search and is answered by the built-in finder', async () => {
  const { db, job, id, master } = setup({ max_usd: 3 })
  db.prepare('UPDATE scan_jobs SET engine_search_id = ? WHERE id = ?').run(SID, id)
  const e = engine({})
  let ran = 0
  assert.equal(await runJob(db, job, { master, ...on(e, { discoverImpl: async () => { ran++; return builtIn() } }) }), 'done')
  assert.ok(ran >= 1)
  assert.deepEqual(e.calls.map(c => c.path), [`/dazl/searches/${SID}/stop`], 'the only request the engine gets is the stop')
})
test('a scan with too little left to spend for an engine search is answered by the built-in finder, and the engine is not asked', async () => {
  const { db, job, id, master } = setup({ max_usd: 1 })
  const e = engine({})
  let ran = 0
  await runJob(db, job, { master, ...on(e, { discoverImpl: async () => { ran++; return builtIn() } }) })
  assert.ok(ran >= 1)
  assert.equal(e.calls.length, 0)
  assert.equal(jobOf(db, id).engine_search_id, null)
})

for (const status of ['incomplete', 'stopped'] as const) {
  test(`an engine search that ended ${status} finishes the scan as a partial result, with the engine's problems in its report`, async () => {
    const { db, job, id, master } = setup()
    const e = engine({ views: [view({ status, problems: ['web search was blocked 2 times by a rate limit, so less was searched than asked'] })] })
    assert.equal(await runJob(db, job, { master, ...on(e) }), 'done')
    const rep = reportOf(db, id).discover
    assert.deepEqual(rep?.cut_short, [`engine_${status}`])
    assert.match(rep?.note ?? '', /web search was blocked 2 times/)
    assert.equal(leadsOf(db, id).length, 1, 'its leads are kept')
  })
}

// Review finding 11: a resumed attempt that returns before the engine branch must not leave the search it saved running.
test('a resumed scan with too little left to spend stops its saved search before it ends budget_stopped', async () => {
  const { db, job, id, master } = setup()
  db.prepare('UPDATE scan_jobs SET engine_search_id = ?, spend_cap_reserved_usd = COALESCE(spend_cap_usd, 3.3334) - 0.1 WHERE id = ?').run(SID, id)
  const e = engine({})
  assert.equal(await runJob(db, job, { master, ...on(e) }), 'failed')
  assert.equal(jobOf(db, id).error, 'budget_stopped')
  assert.deepEqual(e.calls.map(c => c.path), [`/dazl/searches/${SID}/stop`], 'the stop is the only request: nothing is polled or started')
})

test('a retried scan that already started a search polls that search: no second start', async () => {
  const { db, job, id, master } = setup()
  // What an earlier attempt of this scan left behind: the search it started.
  db.prepare('UPDATE scan_jobs SET engine_search_id = ? WHERE id = ?').run(SID, id)
  const e = engine({ views: [viewMeasured()] })
  assert.equal(await runJob(db, job, { master, ...on(e) }), 'done')
  assert.equal(e.posts(), 0)
  assert.ok(e.calls.length >= 1 && e.calls.every(c => c.path === `/dazl/searches/${SID}`))
  assert.equal(leadsOf(db, id).length, 1)
  assert.deepEqual(spendOf(db, id), [0.4])
})

// Review finding 5: the engine refusing to start a search (it is full: 429; or any other 4xx) has started nothing and spent nothing.
// The scan is not failed for it: the built-in finder answers on the reservation already made.
for (const status of [429, 400, 401, 403] as const) {
  test(`the engine answering ${status} to the start: the built-in finder answers the scan on the same reservation`, async () => {
    const { db, job, id, master } = setup()
    const e = engine({ start: status })
    let ran = 0
    assert.equal(await runJob(db, job, { master, ...on(e, { discoverImpl: async () => { ran++; return builtIn() } }) }), 'done')
    assert.ok(ran >= 1, 'the built-in finder ran')
    assert.equal(e.posts(), 1, 'a refused start is not repeated')
    const j = jobOf(db, id)
    assert.deepEqual([j.status, j.error, j.engine_search_id], ['done', null, null])
    const held = heldOf(db, id)
    assert.equal(held.length, 1, 'one reservation: the one made before the engine was asked')
    assert.equal(held[0].reserve_usd, 3)
    assert.ok(typeof held[0].actual_usd === 'number' && held[0].actual_usd < 1, 'settled at what the built-in finder used')
    const rep = reportOf(db, id).discover as { via?: string; engine_refused?: number; usd: number | null }
    assert.equal(rep.via, undefined, 'the leads are not said to come from the engine')
    assert.equal(rep.engine_refused, status, 'the report says the engine was asked and refused')
  })
}
test('the engine failing the start with a 500 may have started a search: the scan ends accounting_uncertain with the reservation kept, and the built-in finder does not run', async () => {
  const { db, job, id, master } = setup()
  const e = engine({ start: 500 })
  assert.equal(await runJob(db, job, { master, ...on(e) }), 'failed')
  const j = jobOf(db, id)
  assert.deepEqual([j.status, j.error, j.engine_search_id], ['failed', 'accounting_uncertain', null])
  assert.deepEqual(spendOf(db, id), [null])
  assert.equal(leadsOf(db, id).length, 0)
})
// The engine's token is the operator's, not the person's Claude key: a scan is never ended with words that blame their key for it.
for (const status of [401, 403] as const) {
  test(`the engine turning its token away (${status}) while a search runs ends the scan accounting_uncertain, never key_rejected`, async () => {
    const { db, job, id, master } = setup()
    const e = engine({ views: [view({ status: 'running' }), status] })
    assert.equal(await runJob(db, job, { master, ...on(e) }), 'failed')
    const j = jobOf(db, id)
    assert.deepEqual([j.status, j.error], ['failed', 'accounting_uncertain'])
    assert.deepEqual(heldOf(db, id).map(h => [h.reserve_usd, h.actual_usd]), [[3, null]], 'the reservation is kept')
  })
}

test('the scan\'s own time limit bounds the search: it is stopped before the limit and what exists is kept as a partial result', async () => {
  const { db, job, id, master } = setup()
  let at = 5_000_000
  const e = engine({ views: [view({ status: 'running' })], afterStop: view({ status: 'stopped' }) })
  const r = await runJob(db, job, { master, ...on(e, { jobBudgetMs: 300_000, clock: () => at, leadEngineSleep: async ms => { at += ms } }) })
  assert.equal(r, 'done')
  assert.equal(e.stops(), 1)
  assert.ok(at < 5_000_000 + 300_000, 'the search was stopped and read inside the scan\'s limit')
  assert.deepEqual(reportOf(db, id).discover?.cut_short, ['engine_deadline'])
  assert.equal(jobOf(db, id).status, 'done')
  assert.equal(leadsOf(db, id).length, 1)
})

test('a scan ended while its search runs stops the search', async () => {
  const { db, job, id, master } = setup()
  const e = engine({ views: [view({ status: 'running' })], onView: n => { if (n === 1) db.prepare("UPDATE scan_jobs SET status = 'failed', error = 'stopped' WHERE id = ?").run(id) } })
  await runJob(db, job, { master, ...on(e) })
  assert.equal(e.stops(), 1)
  assert.equal(leadsOf(db, id).length, 0)
})

test('nothing the engine is sent or answers with is logged, and the token least of all', async () => {
  const { db, job, master } = setup()
  const lines: string[] = []
  const keep = { log: console.log, warn: console.warn, error: console.error, info: console.info }
  const take = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  Object.assign(console, { log: take, warn: take, error: take, info: take })
  try {
    await runJob(db, job, { master, ...on(engine({ views: [view({ leads: [record(), unconfirmed] })] })) })
    const failing = setup()
    await runJob(failing.db, failing.job, { master: failing.master, ...on(engine({ start: 401 })) })
  } finally { Object.assign(console, keep) }
  const said = lines.join('\n')
  for (const secret of [TOKEN, 'Avery Sample', 'Northfield Dental Group', 'Clinic fit-out contractor']) assert.ok(!said.includes(secret), `logged: ${secret}`)
})

test('#2084: an optional signal reading cannot consume the engine start window', async () => {
  const { db, job, id, master } = setup()
  const icp = JSON.stringify({ summary: job.query, signals: recordedSignalWords, exclude: [] })
  db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(icp, id)
  let at = 5_000_000, readings = 0
  const provider = { ...signalProviders.anthropic, completeDetailed: async (...args: Parameters<NonNullable<typeof signalProviders.anthropic.completeDetailed>>) => {
    readings++; at += 6_000
    return signalProviders.anthropic.completeDetailed!(...args)
  } }
  const e = engine({ views: [viewMeasured({ leads: [] })] })
  try {
    const result = await runJob(db, { ...job, icp }, { master, ...on(e, { jobBudgetMs: 85_000, clock: () => at }), providers: { ...signalProviders, anthropic: provider } })
    assert.equal(result, 'done')
    assert.equal(readings, 0)
    assert.equal(reportOf(db, id).discover?.via, 'lead_engine')
    const body = e.calls[0].body as { request: string }
    for (const wording of recordedSignalWords) assert.ok(body.request.includes(wording))
  } finally { db.close() }
})

test('#2084: a timed built-in search keeps its time for discovery instead of an optional reading', async () => {
  const { db, job, id, master } = setup()
  const icp = JSON.stringify({ summary: job.query, signals: recordedSignalWords, exclude: [] })
  db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(icp, id)
  let at = 5_000_000, readings = 0, searches = 0
  let reviewed: string[] | undefined
  const provider = { ...signalProviders.anthropic, completeDetailed: async (...args: Parameters<NonNullable<typeof signalProviders.anthropic.completeDetailed>>) => {
    readings++; at += 90_000
    return signalProviders.anthropic.completeDetailed!(...args)
  } }
  try {
    const result = await runJob(db, { ...job, icp }, { master, discover: true, enrichImpl: null, leadEngine: null,
      jobBudgetMs: 85_000, clock: () => at, providers: { ...signalProviders, anthropic: provider },
      discoverImpl: async input => { searches++; reviewed = input.reviewedSignals; return builtIn() } })
    assert.equal(result, 'done')
    assert.equal(readings, 0)
    assert.ok(searches > 0)
    assert.deepEqual(reviewed, recordedSignalWords)
  } finally { db.close() }
})

test('a confirmed search carries reviewed filters outside the positive audience in the engine request', async () => {
  const { db, job, id, master } = setup()
  const profile = { summary: job.query, signals: recordedSignalWords, exclude: ['Other suppliers'] }
  const icp = JSON.stringify(profile)
  db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(icp, id)
  const e = engine({ views: [viewMeasured({ leads: [] })] })
  try {
    const result = await runJob(db, { ...job, icp }, { master, ...on(e), providers: signalProviders })
    assert.equal(result, 'done')
    const body = e.calls[0].body as { request: string }
    const [target, signals, exclude, guidance] = body.request.split('\n')
    assert.equal(target, 'I sell: Clinic fit-out contractor. I want: Dental groups in a city opening a new clinic.')
    assert.equal(signals, 'REVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(profile.signals))
    assert.equal(exclude, 'REVIEWED EXCLUSIONS (never target these buyers or locations): ' + JSON.stringify(profile.exclude))
    assert.ok(guidance.includes('"interpretation":"Opening a new location"'))
  } finally { db.close() }
})
