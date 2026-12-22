// The capacity probe (scripts/capacity-probe.mts, GetFoolish/dazl-qa#18): its refusals, its cancel-on-timeout and
// cancel-on-interrupt, and the numbers in its summary. Every request goes to a stub server on 127.0.0.1 that speaks the
// three routes the probe uses (/api/health, /api/scan, /api/scan/status, /api/scan/cancel); nothing here reaches a real
// deployment, a provider or a paid call.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { BRIEF, HARD_MAX_CONCURRENCY, MAX_USD_PER_SEARCH, planProbe, runProbe, type Plan } from '../scripts/capacity-probe.mts'

// the command is run with nothing in its environment but PATH (and the NODE_ENV the project's types require): no token variable, and no setting of this test process
const CHILD_ENV: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '', NODE_ENV: 'test' }
const TOKENS = ['tok-alpha-1111', 'tok-bravo-2222', 'tok-charlie-3333', 'tok-delta-4444']
const dir = mkdtempSync(join(tmpdir(), 'capacity-probe-'))
const accountsFile = join(dir, 'accounts.txt')
writeFileSync(accountsFile, `# test accounts, one session token a line\n${TOKENS.join('\n')}\n\n`)

const plan = (args: string[], env: Record<string, string | undefined> = {}) => planProbe(args, env)
const ok = (args: string[], env: Record<string, string | undefined> = {}): Plan => {
  const p = plan(args, env)
  if ('refuse' in p) throw new Error(`unexpected refusal: ${p.refuse}`)
  return p
}
const refusal = (args: string[], env: Record<string, string | undefined> = {}): string => {
  const p = plan(args, env)
  assert.ok('refuse' in p, `expected a refusal for ${args.join(' ')}`)
  for (const t of TOKENS) assert.ok(!p.refuse.includes(t), 'a refusal never repeats a token')
  return p.refuse
}
const base = (target: string, n = 2) => ['--target', target, '--accounts', accountsFile, '--concurrency', String(n), '--max-usd', '2']

// ---------------------------------------------------------------- the stub deployment
type Job = { id: string; token: string; polls: number; cancelled: boolean }
interface StubOpts {
  // what POST /api/scan answers for this token; default: 202 with a job id
  start?: (token: string) => { status: number; body?: unknown; raw?: string; destroy?: boolean; createThenDestroy?: boolean } | undefined
  cancelledCost?: number     // what a cancelled search reports it cost
  // what GET /api/scan/status answers on this job's nth poll (1-based); default: running, no leads
  status?: (job: Job) => { status?: number; body: unknown }
  holdStartsUntil?: number   // answer no start until this many have arrived: proves they were sent together
}
const STUB_COMMIT = '1f3a5c7e9b0d2f4a6c8e0b1d3f5a7c9e1b3d5f70'
async function stub(o: StubOpts = {}) {
  const jobs = new Map<string, Job>()
  const seen = { starts: [] as { token: string; body: Record<string, unknown>; contentType: string; origin: string | undefined }[], cancels: [] as { token: string; job_id: string }[], health: 0, lists: 0, maxStartsWaiting: 0 }
  const waiting: (() => void)[] = []
  const tokenOf = (req: http.IncomingMessage) => /(?:^|;\s*)dazl_session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? ''
  const read = (req: http.IncomingMessage) => new Promise<string>(resolve => { let s = ''; req.on('data', d => { s += d }); req.on('end', () => resolve(s)) })
  const json = (res: http.ServerResponse, status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub')
    const token = tokenOf(req)
    if (req.method === 'GET' && url.pathname === '/api/health') { seen.health++; return json(res, 200, { ok: true, commit: STUB_COMMIT, db: 'sqlite' }) }
    if (!TOKENS.includes(token)) return json(res, 401, { error: 'Not signed in' })
    if (req.method === 'POST' && url.pathname === '/api/scan') {
      const body = JSON.parse(await read(req)) as Record<string, unknown>
      seen.starts.push({ token, body, contentType: String(req.headers['content-type']), origin: req.headers.origin })
      if (o.holdStartsUntil) {
        await new Promise<void>(resolve => {
          waiting.push(resolve)
          seen.maxStartsWaiting = Math.max(seen.maxStartsWaiting, waiting.length)
          if (waiting.length >= o.holdStartsUntil!) for (const w of waiting.splice(0)) w()
        })
      }
      const a = o.start?.(token)
      if (a?.destroy) { req.socket.destroy(); return }
      if (a?.createThenDestroy) { const id = (jobs.size + 1).toString(16).padStart(24, '0'); jobs.set(id, { id, token, polls: 0, cancelled: false }); req.socket.destroy(); return }
      if (a?.raw !== undefined) { res.writeHead(a.status, { 'content-type': 'text/html' }); res.end(a.raw); return }
      if (a) return json(res, a.status, a.body ?? {})
      const id = (jobs.size + 1).toString(16).padStart(24, '0')
      jobs.set(id, { id, token, polls: 0, cancelled: false })
      return json(res, 202, { job_id: id })
    }
    if (req.method === 'GET' && url.pathname === '/api/scan/status') {
      const job = jobs.get(url.searchParams.get('job_id') ?? '')
      if (!job || job.token !== token) return json(res, 404, { error: 'Not found' })
      job.polls++
      if (job.cancelled) return json(res, 200, { job_id: job.id, status: 'failed', error: 'cancelled', lead_count: 0, ...(o.cancelledCost ? { cost: { actual: { model_usd: o.cancelledCost } } } : {}) })
      const a = o.status?.(job) ?? { body: { status: 'running', lead_count: 0 } }
      return json(res, a.status ?? 200, a.body)
    }
    if (req.method === 'GET' && url.pathname === '/api/scan/jobs') {
      seen.lists++
      return json(res, 200, { jobs: [...jobs.values()].filter(j => j.token === token).map(j => ({ id: j.id, query: BRIEF.query, status: j.cancelled ? 'failed' : 'running', created_at: Math.floor(Date.now() / 1000) })) })
    }
    if (req.method === 'POST' && url.pathname === '/api/scan/cancel') {
      if (!String(req.headers['content-type']).includes('application/json')) return json(res, 400, { error: 'Bad request' })   // as lib/same-origin.ts
      const body = JSON.parse(await read(req)) as { job_id: string }
      const job = jobs.get(body.job_id)
      if (!job || job.token !== token) return json(res, 404, { error: 'not_found' })
      job.cancelled = true
      seen.cancels.push({ token, job_id: body.job_id })
      return json(res, 200, { cancelled: true })
    }
    return json(res, 404, { error: 'not found' })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { target, seen, jobs, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }) }
}
const fast = (p: Plan, over: Partial<Plan> = {}): Plan => ({ ...p, pollMs: 20, timeoutMs: 5_000, requestTimeoutMs: 2_000, ...over })

// ---------------------------------------------------------------- caps and refusals
test('the hard caps are what the issue asks for', () => {
  assert.equal(HARD_MAX_CONCURRENCY, 10)
  assert.ok(MAX_USD_PER_SEARCH > 0 && MAX_USD_PER_SEARCH <= 5, 'never above the per-scan ceiling in AGENTS.md')
  assert.ok(BRIEF.query.length >= 3 && BRIEF.offer.length >= 3)
})

test('concurrency: a whole number from 1 to 10, nothing else', () => {
  for (const n of ['11', '50', '0', '-1', '2.5', 'ten', '']) assert.match(refusal(['--target', 'http://127.0.0.1:1', '--accounts', accountsFile, '--concurrency', n, '--max-usd', '2']), /--concurrency/)
  assert.match(refusal(['--target', 'http://127.0.0.1:1', '--accounts', accountsFile, '--max-usd', '2']), /--concurrency/)
  assert.equal(ok(base('http://127.0.0.1:1', 4)).concurrency, 4)
})

test('production is refused unless --i-mean-production is passed', () => {
  for (const t of ['https://dazl.ai', 'https://dazl.ai/', 'https://DAZL.ai/app', 'https://www.dazl.ai', 'https://dazl.ai:443', 'https://dazl.ai./', 'https://dazl.ai..', 'https://dazl.ai...:443/x', 'https://www.dazl.ai..', 'https://user@dazl.ai']) {
    assert.match(refusal(base(t)), /--i-mean-production/, t)
  }
  const p = ok([...base('https://dazl.ai/app?x=1'), '--i-mean-production'])
  assert.equal(p.target, 'https://dazl.ai')
  assert.equal(ok([...base('https://dazl.ai..'), '--i-mean-production']).target, 'https://dazl.ai')
  assert.equal(ok(base('https://Staging.dazl.ai.:8443/x')).target, 'https://staging.dazl.ai:8443')
  assert.equal(p.production, true)
  assert.equal(ok(base('https://staging.dazl.ai')).production, false)
})

test('the target must be named, and plain http is for this machine only', () => {
  assert.match(refusal(['--accounts', accountsFile, '--concurrency', '2', '--max-usd', '2']), /--target/)
  assert.match(refusal(base('not a url')), /--target/)
  assert.match(refusal(base('ftp://127.0.0.1')), /--target/)
  assert.match(refusal(base('http://staging.dazl.ai')), /https/)
  assert.match(refusal(base('http://dazl.ai')), /--i-mean-production|https/)
  assert.equal(ok(base('http://localhost:3100')).target, 'http://localhost:3100')
})

test('--max-usd is required and bounded per search', () => {
  const noCap = ['--target', 'http://127.0.0.1:1', '--accounts', accountsFile, '--concurrency', '2']
  assert.match(refusal(noCap), /--max-usd/)
  for (const v of ['0', '-3', 'lots', 'Infinity']) assert.match(refusal([...noCap, '--max-usd', v]), /--max-usd/)
  // 2 searches may not share more than 2 x the per-search ceiling
  assert.match(refusal([...noCap, '--max-usd', String(2 * MAX_USD_PER_SEARCH + 0.01)]), /--max-usd/)
  const p = ok([...noCap, '--max-usd', '3'])
  assert.equal(p.maxUsd, 3)
  assert.equal(p.perSearchUsd, 1.5)
})

test('accounts: one token per search, from the file or the environment, never repeated or printed', () => {
  assert.match(refusal(base('http://127.0.0.1:1', 5)), /5 .*4|4 .*5/)   // four tokens cannot run five searches
  assert.match(refusal(['--target', 'http://127.0.0.1:1', '--concurrency', '1', '--max-usd', '1']), /--accounts|CAPACITY_PROBE_TOKENS/)
  assert.match(refusal(['--target', 'http://127.0.0.1:1', '--accounts', join(dir, 'missing.txt'), '--concurrency', '1', '--max-usd', '1']), /--accounts/)
  const dup = join(dir, 'dup.txt'); writeFileSync(dup, `${TOKENS[0]}\n${TOKENS[0]}\n`)
  assert.match(refusal(['--target', 'http://127.0.0.1:1', '--accounts', dup, '--concurrency', '2', '--max-usd', '1']), /same token|twice/)
  const bad = join(dir, 'bad.txt'); writeFileSync(bad, 'abc; Path=/\nok-token\n')
  const why = refusal(['--target', 'http://127.0.0.1:1', '--accounts', bad, '--concurrency', '2', '--max-usd', '1'])
  assert.match(why, /line 1/)
  assert.ok(!why.includes('abc'), 'the bad line is named by number, not quoted')
  const env = ok(['--target', 'http://127.0.0.1:1', '--concurrency', '2', '--max-usd', '1'], { CAPACITY_PROBE_TOKENS: `${TOKENS[2]},${TOKENS[3]}` })
  assert.deepEqual(env.tokens, [TOKENS[2], TOKENS[3]])
  // more tokens than searches: only the first N are used
  assert.deepEqual(ok(base('http://127.0.0.1:1', 2)).tokens, TOKENS.slice(0, 2))
})

test('timeouts and unknown flags are checked', () => {
  assert.match(refusal([...base('http://127.0.0.1:1'), '--timeout', '0']), /--timeout/)
  assert.match(refusal([...base('http://127.0.0.1:1'), '--timeout', '99999']), /--timeout/)
  assert.match(refusal([...base('http://127.0.0.1:1'), '--poll', '0.1']), /--poll/)
  assert.match(refusal([...base('http://127.0.0.1:1'), '--concurency', '3']), /--concurency/)
  const p = ok([...base('http://127.0.0.1:1'), '--timeout', '120', '--poll', '2'])
  assert.equal(p.timeoutMs, 120_000)
  assert.equal(p.pollMs, 2_000)
})

test('the command line refuses with exit 2 and makes no request', () => {
  const script = fileURLToPath(new URL('../scripts/capacity-probe.mts', import.meta.url))
  const run = (args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], { encoding: 'utf8', env: CHILD_ENV })
  const over = run(['--target', 'http://127.0.0.1:9', '--accounts', accountsFile, '--concurrency', '11', '--max-usd', '5'])
  assert.equal(over.status, 2)
  assert.match(over.stderr, /--concurrency/)
  const prod = run(['--target', 'https://dazl.ai', '--accounts', accountsFile, '--concurrency', '2', '--max-usd', '2'])
  assert.equal(prod.status, 2)
  assert.match(prod.stderr, /--i-mean-production/)
  const unwritable = run([...base('http://127.0.0.1:9', 2), '--out', join(accountsFile, 'x', 'summary.json')])   // under a file: cannot be created
  assert.equal(unwritable.status, 2)
  assert.match(unwritable.stderr, /--out/)
  const dry = run([...base('http://127.0.0.1:9', 3), '--dry'])   // port 9: anything sent would fail; --dry sends nothing
  assert.equal(dry.status, 0)
  assert.match(dry.stdout, /3 searches at once/)
  for (const out of [over, prod, dry]) for (const t of TOKENS) assert.ok(!(out.stdout + out.stderr).includes(t))
})

// ---------------------------------------------------------------- the run
test('summary: starts, refusals by code, status counts, first result and completion', async () => {
  const s = await stub({
    holdStartsUntil: 4,
    start: token => token === TOKENS[2] ? { status: 409, body: { error: 'scan_active', message: 'A scan is still running.' } }
      : token === TOKENS[3] ? { status: 429, body: { error: 'Too many scans. Try again later.' } } : undefined,
    status: job => job.token === TOKENS[0]
      ? (job.polls === 1 ? { body: { status: 'pending', lead_count: 0 } }
        : job.polls === 2 ? { body: { status: 'running', lead_count: 0 } }
          : job.polls === 3 ? { body: { status: 'running', lead_count: 2 } }
            : { body: { status: 'done', lead_count: 3, cost: { actual: { model_usd: 0.4 } } } })
      : (job.polls < 2 ? { body: { status: 'running', lead_count: 0 } } : { body: { status: 'failed', error: 'provider_failed', lead_count: 0 } }),
  })
  try {
    const p = fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '4', '--max-usd', '4']))
    const sum = await runProbe(p)
    // sent together, as a browser would send them, each with its own account and the same fixed brief and budget
    assert.equal(s.seen.maxStartsWaiting, 4, 'all four starts were in flight before any was answered')
    assert.deepEqual(s.seen.starts.map(x => x.token).sort(), [...TOKENS].sort())
    for (const st of s.seen.starts) {
      assert.match(st.contentType, /application\/json/)
      assert.equal(st.origin, undefined)
      assert.deepEqual(st.body, { query: BRIEF.query, offer: BRIEF.offer, budget: { max_usd: 1 } })
    }
    assert.equal(sum.ended, 'completed')
    assert.equal(sum.target, s.target)
    assert.equal(sum.concurrency, 4)
    assert.equal(sum.max_usd, 4)
    assert.equal(sum.per_search_max_usd, 1)
    assert.equal(sum.health?.commit, STUB_COMMIT)
    assert.deepEqual(sum.starts, { attempted: 4, started: 2, refused: 2, errors: 0, unknown: 0 })
    assert.deepEqual(sum.refusals_by_code, { scan_active: 1, http_429: 1 })
    assert.deepEqual(sum.errors_by_kind, {})
    assert.deepEqual(sum.http_status.start, { 202: 2, 409: 1, 429: 1 })
    assert.equal(sum.http_status.status[200], 4 + 2)
    assert.deepEqual(sum.http_status.cancel, {})
    assert.deepEqual(sum.outcomes, { done: 1, failed: 1 })
    assert.equal(sum.completed, 2)
    assert.equal(sum.cancelled, 0)
    assert.equal(sum.leads_total, 3)
    assert.equal(sum.reported_model_usd, 0.4)
    assert.equal(sum.searches.length, 4)
    const a = sum.searches.find(x => x.outcome === 'done')!
    assert.equal(a.http_status, 202)
    assert.equal(a.lead_count, 3)
    assert.ok(a.start_ms !== null && a.queued_ms !== null && a.first_result_ms !== null && a.complete_ms !== null)
    assert.ok(a.queued_ms! <= a.first_result_ms! && a.first_result_ms! < a.complete_ms!, 'left the queue, then a first lead, then the end')
    const b = sum.searches.find(x => x.outcome === 'failed')!
    assert.equal(b.first_result_ms, null)
    assert.equal(b.error, 'provider_failed')
    assert.equal(sum.timing.first_result_ms.count, 1)
    assert.equal(sum.timing.first_result_ms.max, a.first_result_ms)
    assert.equal(sum.timing.complete_ms.count, 2)
    assert.equal(sum.timing.complete_ms.max, Math.max(a.complete_ms!, b.complete_ms!))
    assert.equal(sum.timing.start_ms.count, 4)
    assert.equal(s.seen.cancels.length, 0)
    assert.equal(s.seen.health, 1)
    const text = JSON.stringify(sum)
    for (const t of TOKENS) assert.ok(!text.includes(t), 'no token in the summary')
    assert.deepEqual(sum.searches.map(x => x.account).sort(), [1, 2, 3, 4])
  } finally { await s.close() }
})

test('on the timeout every search still open is cancelled', async () => {
  const s = await stub({ cancelledCost: 0.25 })   // every job stays running for ever
  try {
    const p = fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '3', '--max-usd', '3']), { timeoutMs: 250 })
    const t0 = Date.now()
    const sum = await runProbe(p)
    assert.ok(Date.now() - t0 < 4_000, 'the run ends at its timeout, not later')
    assert.equal(sum.ended, 'timeout')
    assert.equal(sum.starts.started, 3)
    assert.equal(sum.cancelled, 3)
    assert.equal(sum.completed, 0)
    assert.deepEqual(sum.outcomes, { cancelled: 3 })
    assert.deepEqual(sum.http_status.cancel, { 200: 3 })
    assert.deepEqual(s.seen.cancels.map(c => c.job_id).sort(), [...s.jobs.keys()].sort())
    for (const c of s.seen.cancels) assert.equal(s.jobs.get(c.job_id)!.token, c.token, 'each cancel is sent by the account that started the search')
    assert.equal(sum.left_running, 0)
    assert.equal(sum.reported_model_usd, 0.75, 'what the cancelled searches cost is read after the cancel')
    assert.ok(sum.searches.every(x => x.outcome === 'cancelled' && x.complete_ms === null && x.model_usd === 0.25))
  } finally { await s.close() }
})

test('an interrupt (Ctrl-C) cancels every open search and still returns a summary', async () => {
  const s = await stub()
  try {
    const stop = new AbortController()
    const p = fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '2', '--max-usd', '2']))
    setTimeout(() => stop.abort(), 150)
    const sum = await runProbe(p, { signal: stop.signal })
    assert.equal(sum.ended, 'interrupted')
    assert.equal(sum.cancelled, 2)
    assert.equal(s.seen.cancels.length, 2)
  } finally { await s.close() }
})

test('an interrupt while the starts are still in flight: with no answer and nothing listed, the accounts are reported as unknown', async () => {
  const s = await stub({ holdStartsUntil: 99 })   // starts are held until the stub is closed: none answers in time
  try {
    const stop = new AbortController()
    const p = fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '2', '--max-usd', '2']), { requestTimeoutMs: 400 })
    setTimeout(() => stop.abort(), 100)
    const sum = await runProbe(p, { signal: stop.signal })
    assert.equal(sum.ended, 'interrupted')
    // no answer came back, so the probe cannot know whether a search exists: it says so instead of guessing
    assert.equal(sum.starts.unknown, 2)
    assert.equal(sum.starts.started, 0)
    assert.deepEqual(sum.unknown_start_accounts, [1, 2])
    assert.equal(s.seen.lists, 2, 'each account\'s own list of searches was read to look for one')
    assert.match(sum.notes.join(' '), /account 1, 2/)
  } finally { await s.close() }
})

test('a start whose answer was lost is found in the account\'s list, watched, and cancelled at the timeout', async () => {
  const s = await stub({ start: token => token === TOKENS[0] ? { status: 0, createThenDestroy: true } : token === TOKENS[1] ? { status: 202, body: { queued: true } } : undefined })
  try {
    const p = fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '3', '--max-usd', '3']), { timeoutMs: 250 })
    const sum = await runProbe(p)
    // account 1: the search exists though no answer came back. account 2: a 202 with no id, and nothing in its list.
    assert.deepEqual(sum.starts, { attempted: 3, started: 2, refused: 0, errors: 0, unknown: 1 })
    assert.deepEqual(sum.unknown_start_accounts, [2])
    assert.equal(sum.searches[0].recovered, true)
    assert.deepEqual(sum.errors_by_kind, { start_network: 1, start_no_job_id: 1 })
    assert.equal(sum.cancelled, 2)
    assert.equal(s.seen.cancels.length, 2)
    assert.ok([...s.jobs.values()].every(j => j.cancelled), 'nothing this run started is left running')
  } finally { await s.close() }
})

test('a search that has finished and is only looking up contacts counts as ended, and is not cancelled', async () => {
  const s = await stub({ status: job => job.polls < 2 ? { body: { status: 'running', lead_count: 0 } } : { body: { status: 'enriching', lead_count: 5, quality: { passed: 3, needs_review: 2 } } } })
  try {
    const sum = await runProbe(fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '2', '--max-usd', '2'])))
    assert.equal(sum.ended, 'completed')
    assert.deepEqual(sum.outcomes, { enriching: 2 })
    assert.equal(sum.completed, 2)
    assert.equal(sum.leads_total, 10)
    assert.deepEqual(sum.searches.map(x => x.passed), [3, 3])
    assert.equal(s.seen.cancels.length, 0)
  } finally { await s.close() }
})

test('errors are counted by kind, and a start with no answer is reported as unknown', async () => {
  const s = await stub({
    start: token => token === TOKENS[0] ? { status: 500, raw: '<html>boom</html>' } : token === TOKENS[1] ? { status: 0, destroy: true } : undefined,
    status: job => job.polls === 1 ? { status: 502, body: { error: 'bad gateway' } } : { body: { status: 'running', lead_count: 0 } },
  })
  try {
    const p = fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '3', '--max-usd', '3']), { timeoutMs: 250 })
    const sum = await runProbe(p)
    assert.deepEqual(sum.starts, { attempted: 3, started: 1, refused: 0, errors: 1, unknown: 1 })
    assert.deepEqual(sum.errors_by_kind, { start_http_500: 1, start_network: 1, status_http_502: 1 })
    assert.equal(sum.http_status.start[500], 1)
    assert.equal(sum.http_status.status[502], 1)
    assert.deepEqual(sum.unknown_start_accounts, [2])
    assert.equal(sum.cancelled, 1)
  } finally { await s.close() }
})

test('a cancel that is refused is read once more: ended is ended, anything else is reported as left running', async () => {
  let cancels = 0
  const s = await stub()
  const real = fetch
  // account 1's cancel is refused and its search then reads as ended; account 2's cancel is refused and it is still running
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/api/scan/cancel')) { cancels++; return new Response(JSON.stringify({ error: 'not_cancellable' }), { status: 409, headers: { 'content-type': 'application/json' } }) }
    if (cancels > 0 && url.includes('/api/scan/status') && String(new Headers(init?.headers).get('cookie')).includes(TOKENS[0])) {
      return new Response(JSON.stringify({ status: 'done', lead_count: 4 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return real(input, init)
  }
  try {
    const p = fast(ok(['--target', s.target, '--accounts', accountsFile, '--concurrency', '2', '--max-usd', '2']), { timeoutMs: 200 })
    const sum = await runProbe(p, { fetchImpl })
    assert.equal(sum.ended, 'timeout')
    assert.equal(cancels, 2)
    assert.deepEqual(sum.outcomes, { done: 1, left_running: 1 })
    assert.equal(sum.left_running, 1)
    assert.equal(sum.cancelled, 0)
    assert.deepEqual(sum.errors_by_kind, { cancel_http_409: 2 })
    assert.match(sum.notes.join(' '), /account 2 could not be cancelled/)
  } finally { await s.close() }
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) test(`${signal} on the command itself cancels what it started, writes the summary and exits 1`, async () => {
  const s = await stub()
  try {
    const out = join(dir, `interrupted-${signal}.json`)
    const script = fileURLToPath(new URL('../scripts/capacity-probe.mts', import.meta.url))
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, '--target', s.target, '--accounts', accountsFile, '--concurrency', '3', '--max-usd', '3', '--poll', '1', '--timeout', '60', '--out', out], { env: CHILD_ENV })
    let printed = ''
    child.stdout.on('data', d => { printed += d }); child.stderr.on('data', d => { printed += d })
    const exited = new Promise<number | null>(resolve => child.on('exit', resolve))
    for (let i = 0; i < 100 && s.jobs.size < 3; i++) await new Promise(r => setTimeout(r, 50))
    assert.equal(s.jobs.size, 3, 'the three searches were started')
    child.kill(signal)
    assert.equal(await exited, 1, printed)
    assert.equal(s.seen.cancels.length, 3)
    const sum = JSON.parse(readFileSync(out, 'utf8')) as { ended: string; cancelled: number }
    assert.equal(sum.ended, 'interrupted')
    assert.equal(sum.cancelled, 3)
    for (const t of TOKENS) assert.ok(!printed.includes(t))
  } finally { await s.close() }
})

test('a target whose health check fails starts nothing', async () => {
  const dead = http.createServer((_req, res) => { res.writeHead(503); res.end('{}') })
  await new Promise<void>(resolve => dead.listen(0, '127.0.0.1', resolve))
  let posts = 0
  dead.on('request', req => { if (req.method === 'POST') posts++ })
  try {
    const p = fast(ok(base(`http://127.0.0.1:${(dead.address() as AddressInfo).port}`)))
    const sum = await runProbe(p)
    assert.equal(sum.ended, 'not_started')
    assert.equal(sum.starts.attempted, 0)
    assert.equal(posts, 0)
  } finally { await new Promise<void>(resolve => dead.close(() => resolve())) }
})

test('the summary file is written without tokens', async () => {
  const s = await stub({ status: () => ({ body: { status: 'done', lead_count: 1 } }) })
  try {
    const out = join(dir, 'summary.json')
    const script = fileURLToPath(new URL('../scripts/capacity-probe.mts', import.meta.url))
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', script, '--target', s.target, '--accounts', accountsFile, '--concurrency', '2', '--max-usd', '2', '--poll', '1', '--timeout', '30', '--out', out], { env: CHILD_ENV })
    let printed = ''
    child.stdout.on('data', d => { printed += d }); child.stderr.on('data', d => { printed += d })
    const code = await new Promise<number | null>(resolve => child.on('exit', resolve))
    assert.equal(code, 0, printed)
    const text = readFileSync(out, 'utf8')
    const sum = JSON.parse(text) as { starts: { started: number }; completed: number; ended: string }
    assert.equal(sum.ended, 'completed')
    assert.equal(sum.starts.started, 2)
    assert.equal(sum.completed, 2)
    for (const t of TOKENS) assert.ok(!text.includes(t) && !printed.includes(t), 'no token in the file or on the terminal')
  } finally { await s.close() }
})

// Intent (review, one health verdict): every shared readiness vector decides whether the probe starts anything.
test('the health answer is judged by the shared readiness vectors before anything starts', async () => {
  const vectors = JSON.parse(readFileSync(new URL('../../ops/health-judge-vectors.json', import.meta.url), 'utf8')).vectors as { name: string; status: number; body: unknown; ready: boolean }[]
  for (const v of vectors.filter(x => !x.ready)) {
    const odd = http.createServer((req, res) => { if (req.method === 'POST') posts++; res.writeHead(v.status, { 'content-type': 'application/json' }); res.end(typeof v.body === 'string' ? v.body : JSON.stringify(v.body)) })
    await new Promise<void>(resolve => odd.listen(0, '127.0.0.1', resolve))
    let posts = 0
    try {
      const sum = await runProbe(fast(ok(base(`http://127.0.0.1:${(odd.address() as AddressInfo).port}`))))
      assert.equal(sum.ended, 'not_started', v.name)
      assert.equal(posts, 0, v.name)
    } finally { await new Promise<void>(resolve => odd.close(() => resolve())) }
  }
})
