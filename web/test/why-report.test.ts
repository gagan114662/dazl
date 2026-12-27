// `npm run why` (scripts/why.mts, lib/evals/why.ts): the page every task on search or leads starts from (AGENTS.md, "The loop"). It must
// never read a missing record as a good or a zero result, and must say when what it shows is not the live release.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Trace } from '../lib/evals/trace.ts'
import { decisionSpans, requestGroup } from '../lib/evals/trajectdb.ts'
import { reasonsOf, releasesOf, runsOf, whyReport, withoutRise, type SpanRow } from '../lib/evals/why.ts'

const REQUEST = 'Dental clinics in Oakville', GROUP = requestGroup(REQUEST)!
const NEW = 'a'.repeat(40), OLD = 'b'.repeat(40)
const id = (n: number) => String(n).padStart(32, '0')
const root = (n: number, release: string, at: number, extra: Record<string, unknown> = {}): SpanRow => ({
  trace_id: id(n), start_time: at, attributes: {
    'trajectdb.rollout_group_id': GROUP, 'deployment.environment': 'production', 'service.version': release, 'session.id': `job-${n}`, 'dazl.attempt': 1,
    'dazl.steps': 90, 'dazl.capture_complete': true, 'dazl.accepted_count': 25, 'dazl.ready_count': 9, 'dazl.named_person_rate': 0.8, 'dazl.reachable_rate': 0.92, 'dazl.minutes_to_30_leads': 6.8, 'dazl.failed_steps': 1,
    'dazl.cost_usd': 1.171, 'dazl.cost_complete': true, ...extra,
  },
})
const notReady = (n: number, reason: string, count: number): SpanRow[] => Array.from({ length: count }, () => ({ trace_id: id(n), name: 'lead.readiness', attributes: { 'dazl.ready': false, 'dazl.reason': reason } }))
const decided = (n: number, decision: string, reason?: string): SpanRow => ({ trace_id: id(n), name: 'lead.decision', attributes: { 'dazl.decision': decision, ...(reason ? { 'dazl.reason': reason } : {}) } })
const LOSSES = [...notReady(1, 'no_contact_found', 5), ...notReady(1, 'office_phone_only', 5), ...notReady(1, 'role_unconfirmed', 3), ...notReady(1, 'no_usable_date', 2), ...notReady(1, 'linkedin_only', 1),
  { trace_id: id(1), name: 'lead.readiness', attributes: { 'dazl.ready': true } }, decided(1, 'accepted'), decided(1, 'rejected', 'sorting:not_end_buyer')]
const page = (roots: SpanRow[], rows: SpanRow[] = LOSSES, live: string | null = NEW, asked?: string) => {
  const runs = runsOf(roots, GROUP), { now, before } = releasesOf(runs, asked)
  return whyReport(REQUEST, now, before, reasonsOf(rows), live, withoutRise(runs))
}

test('the page gives Ready, each reason a lead is not Ready with every tied biggest loss, and the change since the last release', () => {
  const text = page([root(1, NEW, 200), root(2, OLD, 100, { 'dazl.ready_count': 0, 'dazl.accepted_count': 36, 'dazl.minutes_to_30_leads': 9.1 })])
  assert.match(text, /Release: aaaaaaaa \(live now\)/)
  assert.match(text, /Run 1 \(newest\): 9 Ready of 25 accepted · named 80% · reachable 92% · 30 leads in 6\.8 min · 1 failed steps · cost \$1\.17/)
  assert.match(text, /5 {2}named, no contact found \[no_contact_found\] {3}<- biggest loss/)
  assert.match(text, /5 {2}only an office phone \[office_phone_only\] {3}<- biggest loss/)
  assert.equal(text.match(/biggest loss/g)?.length, 2)
  assert.match(text, /1 {2}not a buyer .*\[sorting:not_end_buyer\]/)
  assert.match(text, /Change since bbbbbbbb/)
  assert.match(text, /Ready: 0 -> 9 \(\+9\)/)
  assert.match(text, /accepted: 36 -> 25 \(-11\)/)
  assert.doesNotMatch(text, /Record incomplete/)
})

test('a record without its steps or its reasons reads unknown, never 0 or none', () => {
  const noSteps = page([root(1, NEW, 200, { 'dazl.steps': 0, 'dazl.ready_count': 0, 'dazl.accepted_count': 0 }), root(2, OLD, 100)], [])
  assert.match(noSteps, /unknown Ready of unknown accepted/)
  assert.match(noSteps, /unknown: no reasons recorded/)
  assert.match(noSteps, /Ready: 9 -> unknown \(unknown\)/)
  assert.match(page([root(1, NEW, 200)], []), /unknown: no reasons recorded/)
  assert.match(page([root(1, NEW, 200)], notReady(1, 'no_contact_found', 4)), /Record incomplete: 16 leads are not Ready, 4 have a row\./)
  const partial = page([root(1, NEW, 200, { 'dazl.ready_count': 'unknown' })], notReady(1, 'no_contact_found', 4))
  assert.match(partial, /Record incomplete: an unknown number of leads are not Ready, 4 have a row\./)
  assert.doesNotMatch(partial, /biggest loss/)
  assert.match(partial, /Ruled out .*\n {2}unknown: none recorded/)
  assert.match(page([root(1, NEW, 200, { 'dazl.cost_complete': false })]), /cost unknown/)
})

test('#2727 the newest trace counts only failed page reads by reason', () => {
  const read = (name: string, ok: boolean, reason?: string, trace = 1): SpanRow => ({
    trace_id: id(trace), name, attributes: { 'dazl.ok': ok, 'dazl.reason': reason },
  })
  const rows = [
    ...LOSSES, read('page.read', false, 'blocked'), read('page.public_reader', false, 'blocked'),
    read('page.read', false, 'timeout'), read('page.public_reader', false),
    read('page.read', true, 'blocked'), read('web.search', false, 'blocked'), read('page.read', false, 'blocked', 2),
  ]
  assert.match(page([root(1, NEW, 200)], rows), /Failed page reads \(newest run\): 2 blocked, 1 timeout, 1 unknown\./)
  assert.match(page([root(1, NEW, 200)], [read('page.read', true)]), /Failed page reads \(newest run\): 0\./)
  assert.match(page([root(1, NEW, 200)], LOSSES), /Failed page reads \(newest run\): unknown\./)
  const partial = [root(1, NEW, 200, { 'dazl.capture_complete': false })]
  assert.match(page(partial, [read('page.read', true)]), /Failed page reads \(newest run, partial trace\): unknown\./)
  assert.match(page(partial, [read('page.read', false, 'timeout')]), /Failed page reads \(newest run, partial trace\): 1 timeout\./)
})

test('a release that is not live, or a live commit that cannot be read, is said', () => {
  assert.match(page([root(1, NEW, 200)], LOSSES, 'c'.repeat(40)), /NOT LIVE: the site serves cccccccc/)
  assert.match(page([root(1, NEW, 200)], LOSSES, null), /could not read what is live/)
  assert.doesNotMatch(page([root(1, NEW, 200, { 'service.version': undefined })]), /NOT LIVE/)
})

test('the goal counts runs in a row from the newest, and a miss or an unknown ends the row', () => {
  const at = (...ready: unknown[]) => page(ready.map((r, i) => root(i + 1, NEW, 900 - i, { 'dazl.ready_count': r })))
  assert.match(at(9, 6, 5), /Now at 3 of 3/)
  assert.match(at(9, 4, 9), /Now at 1 of 3/)
  assert.match(at('unknown', 9, 9), /Now at 0 of 3/)
})

test('only production runs of this search count, and only the last attempt of each', () => {
  const runs = runsOf([
    root(1, NEW, 200, { 'session.id': 'job', 'dazl.attempt': 1, 'dazl.ready_count': 1 }), root(2, NEW, 150, { 'session.id': 'job', 'dazl.attempt': 2, 'dazl.ready_count': 7 }),
    root(3, NEW, 300, { 'deployment.environment': 'staging' }), root(4, NEW, 300, { 'trajectdb.rollout_group_id': 'other' }),
  ], GROUP)
  assert.deepEqual(runs.map(r => [r.trace, r.ready]), [[id(2), 7]])
  const dated = runsOf([{ ...root(1, OLD, 0), start_time: '2026-12-24T10:00:00Z' }, { ...root(2, NEW, 0), start_time: '2026-12-25T10:00:00Z' }], GROUP)
  assert.deepEqual(dated.map(r => r.release), [NEW, OLD])
})

test('a record cut short keeps its lead scores and says so; only its step counts read unknown', () => {
  const text = page([root(1, NEW, 200, { 'dazl.capture_complete': false })])
  assert.match(text, /9 Ready of 25 accepted .* unknown failed steps · cost unknown · record cut short/)
  assert.match(text, /more may have been ruled out/)
  assert.match(page([root(1, NEW, 200, { 'dazl.minutes_to_30_leads': 'unknown' })]), /never reached 30 leads/)
})

test('the biggest loss is never a company ruled out, however many there are', () => {
  const rows = [...notReady(1, 'no_contact_found', 10), ...notReady(1, 'office_phone_only', 6), ...Array.from({ length: 40 }, () => decided(1, 'rejected', 'sorting:not_end_buyer'))]
  assert.deepEqual(page([root(1, NEW, 200)], rows).split('\n').filter(l => l.includes('<- biggest loss')).map(l => l.trim()), ['10  named, no contact found [no_contact_found]   <- biggest loss'])
})

test('a lead held for review, as the trace copy writes it, is not called ruled out', () => {
  const trace = { id: 't', spans: [], output: { status: 'done', leads: [{ source_url: 'https://a.example/', review_reason: 'source_review_required' }] } } as unknown as Trace
  const rows = decisionSpans(trace, [], '0').map(s => ({ trace_id: s.traceId, name: s.name, attributes: Object.fromEntries(s.attributes.map(a => [a.key, Object.values(a.value)[0]])) }))
  const [found] = [...reasonsOf(rows).values()]
  assert.deepEqual([[...found.review], [...found.ruledOut]], [[['source_review_required', 1]], []])
})

test('the page ends with the loop\'s next step', () => {
  const next = (roots: SpanRow[], rows = LOSSES, live: string | null = NEW) => page(roots, rows, live).split('\n').at(-1)!
  const low = { 'dazl.ready_count': 2, 'dazl.accepted_count': 18 }
  assert.match(next([root(1, NEW, 200, low)]), /Make one change that lowers the biggest loss: no_contact_found or office_phone_only\./)
  assert.match(next([root(1, NEW, 200)]), /Run the search again/)
  assert.match(next([root(1, NEW, 200), root(2, NEW, 190), root(3, NEW, 180)]), /The goal is met/)
  assert.match(next([root(1, NEW, 200, { 'dazl.ready_count': 0, 'dazl.accepted_count': 1 })], notReady(1, 'no_usable_date', 1)), /Too few companies were accepted to reach the goal/)
  assert.match(next([root(1, NEW, 200)], LOSSES, 'c'.repeat(40)), /Do not write code from this page/)
  assert.match(next([root(1, NEW, 200, low)], []), /record is incomplete/)
  const flat = [root(1, NEW, 300, low), root(2, OLD, 200, low), root(3, 'd'.repeat(40), 100, low)]
  assert.match(next(flat), /The last 2 releases did not raise Ready\. If two of them were fixes for this search, STOP .* If not, make one change/)
  // a release that passes is run again, however flat; an unknown live release never leads to code or to "met"
  assert.match(next([root(1, NEW, 300), root(2, OLD, 200), root(3, 'd'.repeat(40), 100)]), /Run the search again/)
  for (const roots of [[root(1, NEW, 200, low)], [root(1, NEW, 200), root(2, NEW, 190), root(3, NEW, 180)]])
    assert.match(next(roots, LOSSES, null), /could not be read.*Do not write code/)
  assert.equal(withoutRise(runsOf([root(1, NEW, 300, low), root(2, OLD, 200, { 'dazl.ready_count': 'unknown' }), root(3, 'd'.repeat(40), 100, low)], GROUP)), 0)
})

// The command against a stand-in for TrajectDB and for the site's health page.
async function why(args: string[], roots: SpanRow[], o: { status?: number; steps?: SpanRow[] } = {}) {
  const asked: { query: string; auth?: string }[] = []
  const server = createServer((req, res) => {
    if (req.url === '/health') return void res.end(JSON.stringify({ ok: true, commit: NEW }))
    let body = ''
    req.on('data', c => { body += c }).on('end', () => {
      const { query } = JSON.parse(body) as { query: string }
      asked.push({ query, auth: req.headers.authorization })
      res.statusCode = o.status ?? 200
      const trace = /\btrace_id = '([\da-f]{32})'/.exec(query)?.[1]
      const names = /\bname IN \(([^)]+)\)/.exec(query)?.[1]?.match(/'[^']+'/g)?.map(name => name.slice(1, -1)) ?? []
      const rows = query.includes("name = 'scan.discovery'") ? roots.map(r => ({ ...r, attributes: JSON.stringify(r.attributes) }))
        : (o.steps ?? LOSSES).filter(r => r.trace_id === trace && r.name !== undefined && names.includes(r.name))
      res.end(JSON.stringify({ rows }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const dir = mkdtempSync(join(tmpdir(), 'why-'))
  try {
    writeFileSync(join(dir, 'key'), 'store-key\n')
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/why.mts', ...args], {
      env: { ...process.env, TRAJECTDB_URL: base, TRAJECTDB_KEY_FILE: join(dir, 'key'), DAZL_HEALTH_URL: `${base}/health` },
    })
    let out = ''
    child.stdout.on('data', (c: Buffer) => { out += c })
    child.stderr.on('data', (c: Buffer) => { out += c })
    return { code: await new Promise<number | null>(r => child.on('close', r)), out, asked }
  } finally { server.close(); rmSync(dir, { recursive: true, force: true }) }
}

test('npm run why prints the page for the loop\'s first search, and only reads', async () => {
  const r = await why([], [root(1, NEW, 200), root(2, OLD, 100)])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Search: Dental clinics in Oakville\nRelease: aaaaaaaa \(live now\)/)
  assert.match(r.out, /biggest loss/)
  assert.ok(r.asked.length === 2 && r.asked.every(a => a.query.startsWith('SELECT ') && a.query.endsWith(' LIMIT 10000') && a.auth === 'Bearer store-key'))
  assert.ok(r.asked[0].query.includes(GROUP), 'only this search is read')
  const earlier = await why(['--release', 'bbbbbbbb'], [root(1, NEW, 200), root(2, OLD, 100)])
  assert.match(earlier.out, /Release: bbbbbbbb \(NOT LIVE/)
})

test('#2727 Why reads both kinds of page failures from the newest run', async () => {
  const failed = (trace: number, name: string, reason: string): SpanRow => ({ trace_id: id(trace), name, attributes: { 'dazl.ok': false, 'dazl.reason': reason } })
  const r = await why([], [root(1, NEW, 200), root(2, OLD, 100)], { steps: [
    failed(1, 'page.read', 'timeout'), failed(1, 'page.public_reader', 'blocked'), failed(2, 'page.public_reader', 'not_found'),
  ] })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Failed page reads \(newest run\): 1 blocked, 1 timeout\./)
})

test('npm run why fails when there is no run, no answer or a bad option', async () => {
  const none = await why(['Another search'], [root(1, NEW, 200)])
  assert.equal(none.code, 1)
  assert.match(none.out, /No recorded run/)
  const down = await why([], [], { status: 500 })
  assert.equal(down.code, 1)
  assert.equal(down.out.trim(), 'TrajectDB could not be read (HTTP 500).')
  assert.equal((await why(['--release', "x' OR 1"], [])).code, 2)
})
