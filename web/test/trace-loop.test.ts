// The trace loop (AGENTS.md, "The loop"; issue #2697) asks TrajectDB where a search loses companies: proposed -> accepted -> named
// -> reachable -> Ready. Recording only, and never a lead's name, address or page text:
//   1. each accepted lead of a search is a lead.readiness row: Ready or not, its route, whether it is dated, one reason if not Ready;
//   2. each search's trace carries ready_count, accepted_count, named_person_rate, reachable_rate, minutes_to_30_leads and
//      failed_steps, "unknown" when the trace does not hold what a score needs, never 0;
//   3. a dataset holds the loop's two requests (../../scoreboard/trace-loop.json);
//   4. each release is an experiment linked to its commit and to its run of both requests (scripts/trajectdb-release.mts).
// The searches here are stored the way a real run stores them: leads saved in the scan store, then beginScanTrace's finish reads
// them, redacts the trace and keeps it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { addEnrichment } from '../lib/connectors/store.ts'
import { COMPANY_INBOX_LABEL } from '../lib/discover/card.ts'
import { discoverJobCounts } from '../lib/discover/state-db.ts'
import { beginScanTrace, capTrace, getTrace, listTraces } from '../lib/evals/capture.ts'
import { traceStep, withTraceSteps } from '../lib/evals/steps.ts'
import type { Trace } from '../lib/evals/trace.ts'
import { otlpBody, trajectSpans, type OtlpSpan } from '../lib/evals/trajectdb.ts'

const T = 'tenant-a', J = 'b'.repeat(24)
const DAY = 86_400_000
const STARTED = Date.now() - 3_600_000 // the run's start; its leads are saved after it
const DATED = new Date(Date.now() - 20 * DAY).toISOString().slice(0, 10) // inside the default year-long window

type Lead = { date?: string | null; review?: string | null; fit?: number; savedAfterS?: number }
function store(query = 'Dental clinics in Oakville') {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, candidates, created_at) VALUES (?, ?, 'x', '(from request)', '-', ?, 'running', 9, ?)")
    .run(J, T, query, Math.floor(STARTED / 1000))
  const lead = (id: string, o: Lead = {}) =>
    db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, confidence, evidence_excerpt, review_reason, event_date, event_date_proof, fit, intent, company_domain, source_kind, created_at)
      VALUES (?, ?, '', ?, 'opened a second clinic location', ?, 85, 'opened a second clinic location this month', ?, ?, ?, ?, 4, ?, 'discover', ?)`)
      .run(id, J, `Clinic ${id}`, `https://${id}.example/news`, o.review ?? null, o.date === undefined ? DATED : o.date, o.date === null || o.review ? null : 'page_bound',
        o.fit ?? 4, `${id}.example`, Math.floor(STARTED / 1000) + (o.savedAfterS ?? 60))
  const row = (id: string, kind: string, value: string, connector = 'discover', page = `https://${id}.example/team`) =>
    addEnrichment(db, T, id, { connector, kind, value, label: kind === 'email' ? 'email verified on source page' : 'x', confidence: null, source_url: page, source_date: DATED, retrieved_at: 1 })
  return { db, lead, row, person: (id: string) => row(id, 'person', 'Dana Ruiz, Practice Owner') }
}

// One search with a lead for each route and each common reason, as the product stores them (see discover-counts-agree-1238).
function everyRoute() {
  const s = store()
  const { lead, row, person } = s
  lead('email'); person('email'); row('email', 'email', 'dana.ruiz@email.example'); row('email', 'deliverability', '@email.example|mx_found')
  lead('likely'); person('likely'); row('likely', 'likely_email', 'dana.ruiz@likely.example')
  lead('linkedin'); person('linkedin'); row('linkedin', 'linkedin', 'https://www.linkedin.com/in/dana-ruiz/')
  lead('phone'); person('phone'); row('phone', 'company_phone', '+1 905 555 0100', 'sitecrawl', 'https://phone.example/contact')
  lead('inbox'); person('inbox'); row('inbox', 'email', 'info@inbox.example')
  lead('nobody')
  lead('refused'); person('refused'); row('refused', 'email', 'dana.ruiz@refused.example'); row('refused', 'deliverability', 'dana.ruiz@refused.example|rejected')
  lead('undated', { date: null }); person('undated'); row('undated', 'email', 'dana.ruiz@undated.example'); row('undated', 'deliverability', '@undated.example|mx_found')
  lead('unfit', { fit: 0 }); person('unfit'); row('unfit', 'email', 'dana.ruiz@unfit.example'); row('unfit', 'deliverability', '@unfit.example|mx_found')
  lead('unsure', { review: 'source_review_required' }); person('unsure')
  return s
}

// Stores the search's trace as a finished run does, with the steps given, and reads it back.
async function captured(db: Database.Database, steps: ('ok' | 'failed')[] = ['ok', 'ok', 'failed']) {
  const job = { id: J, user_id: T, attempts: 1, query: (db.prepare('SELECT query FROM scan_jobs WHERE id = ?').get(J) as { query: string }).query }
  const cap = beginScanTrace(job, {}, { env: { DAZL_TRACE_CAPTURE: '1' }, db: async () => sqliteDb(db), settleMs: 0, now: () => STARTED })
  assert.ok(cap, 'capture is on')
  await withTraceSteps(cap.recorder, async () => {
    for (const [i, s] of steps.entries()) await traceStep('search', 'web.search', () => ({ queries: [`query ${i}`] }), async note => { if (s === 'failed') note.fail('search_unavailable') })
  })
  const id = await cap.finish('done')
  assert.ok(id, 'the trace was stored')
  const row = (await listTraces(sqliteDb(db), T)).find(r => r.id === id)!
  const trace = (await getTrace(sqliteDb(db), T, id))!
  return { row, trace }
}

const attr = (s: OtlpSpan, key: string) => {
  const v = s.attributes.find(a => a.key === key)?.value as Record<string, unknown> | undefined
  return v ? 'intValue' in v ? Number(v.intValue) : Object.values(v)[0] : undefined
}
const readinessRows = (spans: OtlpSpan[]) => spans.filter(s => s.name === 'lead.readiness')
  .map(s => ({ host: attr(s, 'url.domain'), ready: attr(s, 'dazl.ready'), route: attr(s, 'dazl.route'), has_date: attr(s, 'dazl.has_date'), named: attr(s, 'dazl.named'), reason: attr(s, 'dazl.reason') }))
  .sort((a, b) => String(a.host).localeCompare(String(b.host)))
const SCORES = ['ready_count', 'accepted_count', 'named_person_rate', 'reachable_rate', 'minutes_to_30_leads', 'failed_steps'] as const
const scoresOf = (root: OtlpSpan) => Object.fromEntries(SCORES.map(k => [k, attr(root, `dazl.${k}`)]))

test('each accepted lead is one lead.readiness row with its route, date and the reason it is not Ready', async t => {
  const { db } = everyRoute()
  t.after(() => db.close())
  const { row, trace } = await captured(db)
  const spans = trajectSpans(row, trace)
  assert.deepEqual(readinessRows(spans), [
    { host: 'email.example', ready: true, route: 'own_email', has_date: true, named: true, reason: undefined },
    { host: 'inbox.example', ready: false, route: 'shared_inbox', has_date: true, named: true, reason: 'shared_inbox_only' },
    { host: 'likely.example', ready: false, route: 'likely_email', has_date: true, named: true, reason: 'likely_email_only' },
    { host: 'linkedin.example', ready: false, route: 'linkedin', has_date: true, named: true, reason: 'linkedin_only' },
    { host: 'nobody.example', ready: false, route: 'none', has_date: true, named: false, reason: 'no_named_person' },
    { host: 'phone.example', ready: false, route: 'office_phone', has_date: true, named: true, reason: 'office_phone_only' },
    // Its own address refuses mail, so it is no route.
    { host: 'refused.example', ready: false, route: 'none', has_date: true, named: true, reason: 'email_cannot_receive_mail' },
    { host: 'undated.example', ready: false, route: 'own_email', has_date: false, named: true, reason: 'no_usable_date' },
    { host: 'unfit.example', ready: false, route: 'own_email', has_date: true, named: true, reason: 'unfit' },
  ], 'the lead held for review is not accepted, so it has no row')
  // Each row is a child of its lead's accept decision.
  const decisions = new Map(spans.filter(s => s.name === 'lead.decision').map(s => [s.spanId, s]))
  for (const r of spans.filter(s => s.name === 'lead.readiness')) {
    const parent = decisions.get(r.parentSpanId!)
    assert.ok(parent, 'its parent is a lead decision')
    assert.equal(attr(parent, 'dazl.decision'), 'accepted')
    // A decision carries its host only as a hash (#2703, owned by trace-lead-decisions.test.ts), worked out here from the row's host.
    assert.equal(attr(parent, 'dazl.host_hash'), createHash('sha256').update(`dazl.host:${attr(r, 'url.domain')}`).digest('hex').slice(0, 16))
  }
  // Ready is the product's own count: the one the Leads header shows for this search.
  assert.equal(readinessRows(spans).filter(r => r.ready).length, (await discoverJobCounts(sqliteDb(db), T, J))?.ready)
})

// Owner, 2026-12-25: "info kinds of emails dont count as leads". The company's own site prints only its inbox, beside the named
// owner. On the Dental search on dazl.ai such leads were recorded Ready, most with an office phone as their best other route; they
// are not Ready, whatever their mailbox check says, and their row says what they have instead.
test('a shared inbox beside a named owner is recorded as not Ready, with the route it has instead', async t => {
  for (const [routing, extra, expected] of [
    [null, null, { route: 'shared_inbox', reason: 'shared_inbox_only' }],
    ['info@owner.example|accepted', null, { route: 'shared_inbox', reason: 'shared_inbox_only' }],
    ['info@owner.example|rejected', null, { route: 'shared_inbox', reason: 'shared_inbox_only' }],
    ['info@owner.example|accepted', 'phone', { route: 'office_phone', reason: 'office_phone_only' }],
    ['info@owner.example|accepted', 'linkedin', { route: 'linkedin', reason: 'linkedin_only' }],
  ] as const) {
    const { db, lead, person, row } = store()
    t.after(() => db.close())
    lead('owner'); person('owner')
    addEnrichment(db, T, 'owner', { connector: 'discover', kind: 'email', value: 'info@owner.example', label: COMPANY_INBOX_LABEL, confidence: null, source_url: 'https://owner.example/contact', source_date: DATED, retrieved_at: 1 })
    if (routing) row('owner', 'deliverability', routing)
    if (extra === 'phone') row('owner', 'company_phone', '+1 905 555 0100', 'sitecrawl', 'https://owner.example/contact')
    if (extra === 'linkedin') row('owner', 'linkedin', 'https://www.linkedin.com/in/owner-example/')
    const { row: stored, trace } = await captured(db)
    assert.deepEqual(readinessRows(trajectSpans(stored, trace)), [{ host: 'owner.example', ready: false, has_date: true, named: true, ...expected }])
    assert.equal((await discoverJobCounts(sqliteDb(db), T, J))?.ready, 0, 'the Leads header counts it as not Ready too')
  }
})

test('the readiness rows and scores carry no name, address, phone number, request or page text', async t => {
  const { db } = everyRoute()
  t.after(() => db.close())
  const { row, trace } = await captured(db)
  // The stored trace keeps each lead's company, page address and quote, and the request; the copy keeps none of them. The person,
  // address, profile and phone number the readiness was read from are not in the trace at all, and must not reach the copy either.
  const held = [trace.input.request, ...trace.output!.leads.flatMap(l => [l.company, l.source_url, l.excerpt ?? ''])]
  const stored = JSON.stringify(trace)
  assert.deepEqual(held.filter(h => !h || !stored.includes(h)), [], 'the stored trace holds what the copy must leave out')
  const copied = JSON.stringify(otlpBody(trajectSpans(row, trace)))
  for (const kept of [...held, 'Dana', 'Ruiz', 'Practice Owner', '@', '555 0100', 'linkedin.com'])
    assert.ok(!copied.includes(kept), `the copy kept ${JSON.stringify(kept)}`)
})

test('each search carries its six scores', async t => {
  const { db } = everyRoute()
  t.after(() => db.close())
  const { row, trace } = await captured(db)
  // Nine accepted leads: one Ready, eight named (all but the lead with nobody on it), seven with a route (not that one, nor the one
  // whose address refuses mail); three steps, one failed.
  assert.deepEqual(scoresOf(trajectSpans(row, trace)[0]),
    { ready_count: 1, accepted_count: 9, named_person_rate: 0.889, reachable_rate: 0.778, minutes_to_30_leads: 'unknown', failed_steps: 1 })
})

test('minutes_to_30_leads runs from the start of the run to the save of its 30th accepted lead', async t => {
  const { db, lead } = store()
  t.after(() => db.close())
  // 31 accepted leads saved 20 seconds apart, stored in reverse order, and one held for review saved first: the 30th accepted is
  // saved 30 * 20 = 600 seconds after the start.
  for (let i = 31; i >= 1; i--) lead(`c${i}`, { savedAfterS: 20 * i })
  lead('held', { review: 'source_review_required', savedAfterS: 1 })
  const { row, trace } = await captured(db)
  const root = trajectSpans(row, trace)[0]
  assert.equal(attr(root, 'dazl.accepted_count'), 31)
  assert.equal(attr(root, 'dazl.minutes_to_30_leads'), 10)

  db.prepare("DELETE FROM leads WHERE id IN ('c30', 'c31')").run()
  const fewer = await captured(db)
  assert.equal(attr(trajectSpans(fewer.row, fewer.trace)[0], 'dazl.minutes_to_30_leads'), 'unknown', '29 accepted leads never reach 30')
})

test('a score the trace cannot answer is unknown, never 0', async t => {
  const { db } = everyRoute()
  t.after(() => db.close())
  const { row, trace } = await captured(db, [])
  const root = (x: Trace) => scoresOf(trajectSpans(row, x)[0])
  assert.equal(root(trace).failed_steps, 'unknown', 'no steps recorded')

  // A trace stored before readiness was recorded: the leads are counted, nothing else about them is known.
  const before = { ...trace, output: { ...trace.output!, leads: trace.output!.leads.map(l => Object.fromEntries(Object.entries(l).filter(([k]) => k !== 'readiness' && k !== 'saved_at'))) } } as Trace
  assert.deepEqual(root(before), { ready_count: 'unknown', accepted_count: 9, named_person_rate: 'unknown', reachable_rate: 'unknown', minutes_to_30_leads: 'unknown', failed_steps: 'unknown' })
  assert.equal(readinessRows(trajectSpans(row, before)).length, 0)

  // Leads dropped to fit the store: not even the count is known.
  const omitted = capTrace(trace, 1_500)
  assert.equal(omitted.capture?.leads_omitted, 10, 'the store kept no lead of the ten')
  assert.deepEqual(root(omitted), { ready_count: 'unknown', accepted_count: 'unknown', named_person_rate: 'unknown', reachable_rate: 'unknown', minutes_to_30_leads: 'unknown', failed_steps: 'unknown' })
})

test('a search that accepted nothing has a known zero, and its rates are unknown', async t => {
  const { db, lead } = store()
  t.after(() => db.close())
  lead('held', { review: 'source_review_required' })
  const { row, trace } = await captured(db, ['ok'])
  assert.deepEqual(scoresOf(trajectSpans(row, trace)[0]),
    { ready_count: 0, accepted_count: 0, named_person_rate: 'unknown', reachable_rate: 'unknown', minutes_to_30_leads: 'unknown', failed_steps: 0 })
})

type Posted = { score_id: string; trace_id: string; name: string; value: unknown; source: string; experiment_id: string; dataset_item_id: string; is_deleted?: boolean }
// Runs the release script with these rows against a stand-in TrajectDB on this machine that answers each path with its status,
// and a query for the experiment's scores with `stored`.
async function release(input: string, commit: string, status: Record<string, number> = {}, stored: Posted[] = []) {
  const got: { path: string; auth: string; body: Record<string, unknown> }[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      got.push({ path: req.url!, auth: String(req.headers.authorization), body: JSON.parse(body) })
      const answer = req.url === '/api/v1/query' ? { columns: ['score_id', 'trace_id', 'name', 'dataset_item_id'], rows: stored.map(({ score_id, trace_id, name, dataset_item_id }) => ({ score_id, trace_id, name, dataset_item_id })) } : {}
      res.writeHead(status[req.url!] ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'trajectdb-release-'))
  try {
    writeFileSync(join(dir, 'key'), `${STORE_KEY}\n`)
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/trajectdb-release.mts', commit], {
      env: { ...process.env, TRAJECTDB_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, TRAJECTDB_KEY_FILE: join(dir, 'key') },
    })
    let out = ''
    child.stdout.on('data', (c: Buffer) => { out += c })
    child.stderr.on('data', (c: Buffer) => { out += c })
    child.stdin.end(input)
    const code = await new Promise<number | null>(r => child.on('close', r))
    return { code, out, got, body: (path: string) => got.find(g => g.path === path)?.body }
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
const STORE_KEY = 'fixture-trajectdb-key'
const DENTAL = 'Dental clinics in Oakville', SAAS = 'Series A SaaS companies in Toronto that are hiring'

// Both loop searches stored on one release, each its own stored trace. A served build stamps its commit on its traces (capture.ts);
// this one is set, as the commit of a checkout is not the release's.
async function releaseRuns() {
  const dental = everyRoute()
  const saas = store(SAAS)
  saas.lead('hiring'); saas.person('hiring')
  const commit = '3f9c2a7be41d05c6e8a9b0f1d2c3e4a5b6c7d8e9'
  const onRelease = async (db: Database.Database, steps?: ('ok' | 'failed')[]) => {
    const r = await captured(db, steps)
    db.close()
    return { ...r, trace: { ...r.trace, agent: { ...r.trace.agent, commit } } }
  }
  const a = await onRelease(dental.db), b = await onRelease(saas.db, ['ok'])
  const line = (r: typeof a, o: Partial<Trace> = {}, created = r.row.created_at) => JSON.stringify({ ...r.row, created_at: created, trace: JSON.stringify({ ...r.trace, ...o }) })
  return { a, b, commit, line }
}

test('the dataset holds the loop\'s two requests, keyed by the id their runs carry', async () => {
  const { a, commit, line } = await releaseRuns()
  const { body, got } = await release(`${line(a)}\n`, commit)
  assert.equal(got[0].auth, `Bearer ${STORE_KEY}`)
  const dataset = body('/api/v1/datasets') as { name: string; version: number; items: { item_id: string; input: { request: string } }[] }
  assert.equal(dataset.name, 'dazl-trace-loop')
  assert.equal(dataset.version, 1)
  // The ids are the first 12 hex characters of the sha256 of each request, lowercased: the rollout group of every run of it.
  assert.deepEqual(dataset.items.map(i => [i.item_id, i.input.request]), [['52c995e544f7', DENTAL], ['5d2efbe5222f', SAAS]])
  assert.equal(attr(trajectSpans(a.row, a.trace)[0], 'trajectdb.rollout_group_id'), '52c995e544f7')
  assert.deepEqual(JSON.parse(readFileSync(new URL('../../scoreboard/trace-loop.json', import.meta.url), 'utf8')).requests, [DENTAL, SAAS])
})

test('a release is an experiment linked to its commit and to its latest run of both searches, with their scores', async () => {
  const { a, b, commit, line } = await releaseRuns()
  const earlier = line(a, { id: 'an-earlier-run' }, a.row.created_at - 600)
  const otherRelease = line(b, { id: 'another-release', agent: { ...b.trace.agent, commit: 'f'.repeat(40) } }, b.row.created_at + 600)
  const { code, out, body } = await release([earlier, line(a), otherRelease, line(b)].join('\n') + '\n', commit)
  assert.equal(code, 0, out)
  const experiment = body('/api/v1/experiments') as { experiment_id: string; dataset_name: string; dataset_version: number; agent_name: string; agent_version: string; config: { commit: string; searches: Record<string, string> } }
  assert.equal(experiment.experiment_id, `release-${commit.slice(0, 8)}`)
  assert.deepEqual([experiment.dataset_name, experiment.dataset_version, experiment.agent_name, experiment.agent_version, experiment.config.commit], ['dazl-trace-loop', 1, 'dazl-scan', commit, commit])
  // Each search names the TrajectDB trace its copy is stored under.
  assert.deepEqual(experiment.config.searches, { '52c995e544f7': trajectSpans(a.row, a.trace)[0].traceId, '5d2efbe5222f': trajectSpans(b.row, b.trace)[0].traceId })

  const scores = (body('/api/v1/scores') as { scores: Posted[] }).scores
  assert.equal(scores.length, 12)
  assert.ok(scores.every(s => s.experiment_id === experiment.experiment_id && s.source === 'PROGRAMMATIC' && s.trace_id === experiment.config.searches[s.dataset_item_id]))
  const of = (item: string) => Object.fromEntries(scores.filter(s => s.dataset_item_id === item).map(s => [s.name, s.value]))
  assert.deepEqual(of('52c995e544f7'), { ready_count: 1, accepted_count: 9, named_person_rate: 0.889, reachable_rate: 0.778, minutes_to_30_leads: 'unknown', failed_steps: 1 })
  // The hiring lead is dated and names its person, but no route to them was found, so it is not Ready.
  assert.deepEqual(of('5d2efbe5222f'), { ready_count: 0, accepted_count: 1, named_person_rate: 1, reachable_rate: 0, minutes_to_30_leads: 'unknown', failed_steps: 0 })
  assert.match(out, /"trajectdb_release":"done","experiment":"release-[0-9a-f]{8}","rows":4,"refused":0,"searches":2,"found":2,"missing":0,"scores":12,"replaced":0/)
  assert.ok(!out.includes(STORE_KEY) && !out.includes(DENTAL) && !out.includes(SAAS), out)
})

// TrajectDB keeps a score per trace: recording a release again, after a newer run of a search, would leave the older run's scores
// beside the newer run's and every comparison would count both.
test('a release recorded again names its newer run and deletes the scores of the run it named before', async () => {
  const { a, b, commit, line } = await releaseRuns()
  const first = await release(`${line(a)}\n${line(b)}\n`, commit)
  assert.equal(first.code, 0, first.out)
  const kept = (first.body('/api/v1/scores') as { scores: Posted[] }).scores
  const newer = line(a, { id: 'a-newer-run' }, a.row.created_at + 600)
  const again = await release(`${line(a)}\n${line(b)}\n${newer}\n`, commit, {}, kept)
  assert.equal(again.code, 0, again.out)
  const newerTrace = trajectSpans(a.row, { ...a.trace, id: 'a-newer-run' })[0].traceId, olderTrace = trajectSpans(a.row, a.trace)[0].traceId
  assert.equal((again.body('/api/v1/experiments') as { config: { searches: Record<string, string> } }).config.searches['52c995e544f7'], newerTrace)
  const sent = (again.body('/api/v1/scores') as { scores: Posted[] }).scores
  assert.deepEqual(sent.filter(s => s.is_deleted).map(s => [s.trace_id, s.name, s.score_id]).sort(), kept.filter(s => s.trace_id === olderTrace).map(s => [s.trace_id, s.name, s.score_id]).sort())
  assert.equal(sent.filter(s => s.is_deleted).length, 6, 'the older run\'s six scores')
  assert.deepEqual(sent.filter(s => !s.is_deleted).map(s => s.trace_id).sort(), [...Array(6).fill(newerTrace), ...Array(6).fill(trajectSpans(b.row, b.trace)[0].traceId)].sort())
  assert.match(again.out, /"scores":12,"replaced":6/)
})

test('a release with no run of a search records it as unknown and fails', async () => {
  const { a, commit, line } = await releaseRuns()
  const { code, out, body } = await release(`${line(a)}\n`, commit)
  assert.equal(code, 1)
  assert.deepEqual((body('/api/v1/experiments') as { config: { searches: Record<string, string> } }).config.searches, { '52c995e544f7': trajectSpans(a.row, a.trace)[0].traceId, '5d2efbe5222f': 'unknown' })
  assert.equal((body('/api/v1/scores') as { scores: unknown[] }).scores.length, 6)
  assert.match(out, /"found":1,"missing":1/)
})

test('a dataset already stored still records the release; a refused experiment fails it', async () => {
  const { a, b, commit, line } = await releaseRuns()
  const rows = `${line(a)}\n${line(b)}\n`
  const stored = await release(rows, commit, { '/api/v1/datasets': 409 })
  assert.equal(stored.code, 0, stored.out)
  assert.ok(stored.body('/api/v1/experiments') && stored.body('/api/v1/scores'))
  const refused = await release(rows, commit, { '/api/v1/experiments': 500 })
  assert.equal(refused.code, 1)
  assert.equal(refused.body('/api/v1/scores'), undefined, 'no scores for an experiment that was not stored')
  assert.match(refused.out, /"trajectdb_release":"send_failed","step":"experiment","status":500/)
})
