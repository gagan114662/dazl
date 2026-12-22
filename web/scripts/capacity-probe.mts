// Capacity probe (GetFoolish/dazl-qa#18): starts N searches AT ONCE against one named deployment, each from its own
// test account, and writes down what happened: how many started, how many were refused and why, how long each waited in
// the queue, how long to its first lead and to its end, every HTTP status seen, and what went wrong. It is the
// measurement the issue asks for, made safe to run on purpose: nothing runs unless a person names the target, the
// accounts and a dollar limit, and it stops everything it started on a timeout or Ctrl-C.
//
// THIS STARTS REAL SEARCHES. Each one costs real money on whichever key the account runs on (its own Claude key, or
// dazl's trial key for an account without one). Run it only with the owner's go-ahead, in an agreed window.
//
//   cd web && node --experimental-strip-types --no-warnings scripts/capacity-probe.mts \
//        --target https://staging.dazl.ai --accounts ~/.config/dazl/probe-accounts.txt --concurrency 5 --max-usd 5 \
//        [--timeout 900] [--poll 5] [--out file.json] [--dry] [--i-mean-production]
//
// --target       the deployment's address. https, except for this machine (localhost / 127.0.0.1). https://dazl.ai is
//                refused unless --i-mean-production is also passed.
// --accounts     a file of session tokens, one per line (blank lines and # comments ignored): the value of the
//                dazl_session cookie of a signed-in TEST account. One search per account, because the product allows one
//                active search per workspace (app/api/scan/route.ts), so N searches need N accounts. Without the flag the
//                tokens are read from CAPACITY_PROBE_TOKENS (comma or newline separated). Tokens are sent only to the
//                target, as the cookie, and are never printed, logged or written to the summary: accounts are numbered.
// --concurrency  how many searches to start at once: 1 to 10. Above 10 is refused; raising the cap is a code change.
// --max-usd      required. The most the whole run may spend on model calls, in US dollars. It is divided evenly and sent with every
//                search as that search's own limit (budget.max_usd, lib/scan/run-budget.ts); at most US$3 a search. That
//                limit bounds the search's model calls; the product's own hard cap per search (lib/scan/spend-cap.ts)
//                and any trial or account limit still apply on top. A search with a limit also skips the paid contact
//                pass, so this measures finding leads, not enriching them.
// --timeout      seconds before every search still open is cancelled (default 900, at most 3600). A start that got no
//                answer is looked up in the account's own list of searches (GET /api/scan/jobs) so it can be cancelled too.
// --poll         seconds between status reads of each search (default 5, at least 1).
// --out          where the JSON summary goes (default ../../capacity-probe-results/<time>.json, outside the repository).
// --dry          print the plan and stop: no request is made.
//
// What it calls on the target, and nothing else: GET /api/health once (if that fails, nothing starts), POST /api/scan
// once per account, GET /api/scan/status per search per poll (the same read the product's own page makes, which also
// lets a queued search be picked up), POST /api/scan/cancel for each search still open at the
// timeout or on Ctrl-C (or kill, or a closed terminal), and GET /api/scan/jobs only for an account whose start got no answer. A cancel stops new steps; a step already running may finish and be billed (the route says so).
// Each account's hourly allowance of 10 starts (app/api/scan/route.ts) is used by one per run, refused or not.
// Exit 0: every started search ended by itself. Exit 1: the run was cut short, could not start, or left something
// running (the summary says which). Exit 2: refused before any request (bad flags, caps, production without the flag).
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const HARD_MAX_CONCURRENCY = 10
export const MAX_USD_PER_SEARCH = 3     // under the product's own per-search hard cap (CA$5, about US$3.33) and AGENTS.md's US$5 ceiling
export const BRIEF = {                  // the same request for every search, so runs compare with each other
  query: 'Independent dental clinics in Toronto that opened a new location or started hiring front-desk staff in the last 90 days',
  offer: 'Online appointment scheduling software for clinics',
}
const PRODUCTION_HOSTS = new Set(['dazl.ai', 'www.dazl.ai'])
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const VALUE_FLAGS = ['target', 'accounts', 'concurrency', 'max-usd', 'timeout', 'poll', 'out']
const BOOL_FLAGS = ['i-mean-production', 'dry']
const JOB = /^[a-f0-9]{24}$/
const TOKEN = /^[A-Za-z0-9._~+/=-]{8,512}$/   // a cookie value: no spaces, semicolons or control characters
// What the status read says when a search is over: done, failed (a cancelled one reads failed), or enriching (the search
// itself has finished and saved its leads; the product is still looking up contacts, which cannot be cancelled).
const ENDED = new Set(['done', 'failed', 'enriching'])

export interface Plan {
  target: string; production: boolean; concurrency: number; maxUsd: number; perSearchUsd: number
  tokens: string[]; timeoutMs: number; pollMs: number; requestTimeoutMs: number; out: string | null; dry: boolean
}
type Env = Record<string, string | undefined>

// The run a command line asks for, or the reason it is refused. Reads the accounts file; makes no request.
export function planProbe(argv: string[], env: Env): Plan | { refuse: string } {
  const no = (refuse: string) => ({ refuse: `${refuse} Not running.` })
  const opts = new Map<string, string>(), flags = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const name = a.startsWith('--') ? a.slice(2) : null
    if (name && BOOL_FLAGS.includes(name)) flags.add(name)
    else if (name && VALUE_FLAGS.includes(name)) { if (i + 1 >= argv.length) return no(`--${name} needs a value.`); opts.set(name, argv[++i]) }
    else return no(`${name ? `--${name.replace(/[^a-z0-9-]/gi, '').slice(0, 30)}` : 'An argument'} is not an option of this script.`)
  }

  const rawTarget = opts.get('target')
  if (!rawTarget) return no('--target is required: the address of the deployment to measure.')
  let url: URL
  try { url = new URL(rawTarget) } catch { return no('--target is not an address (expected something like https://staging.dazl.ai).') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return no('--target must be an https address.')
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')   // dazl.ai. and dazl.ai.. are dazl.ai
  const production = PRODUCTION_HOSTS.has(host)
  if (production && !flags.has('i-mean-production')) return no('--target is production (dazl.ai). Real customers share that server; pass --i-mean-production as well if that is what the owner agreed to.')
  if (url.username || url.password) return no('--target must not carry a user name or password.')
  if (url.protocol === 'http:' && !LOCAL_HOSTS.has(host)) return no('--target must be https: plain http is accepted for this machine only (localhost, 127.0.0.1), because the account tokens travel with every request.')
  if (!host) return no('--target is not an address (expected something like https://staging.dazl.ai).')
  const target = `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`

  const rawN = opts.get('concurrency') ?? ''
  const concurrency = /^[0-9]{1,3}$/.test(rawN) ? Number(rawN) : NaN
  if (!(concurrency >= 1 && concurrency <= HARD_MAX_CONCURRENCY)) return no(`--concurrency must be a whole number from 1 to ${HARD_MAX_CONCURRENCY}: how many searches to start at once.`)

  const rawUsd = opts.get('max-usd')
  const maxUsd = rawUsd !== undefined && /^[0-9]+(\.[0-9]+)?$/.test(rawUsd) ? Number(rawUsd) : NaN
  const perSearchUsd = Math.floor((maxUsd / concurrency) * 100) / 100
  if (!(maxUsd > 0) || !(perSearchUsd >= 0.01)) return no('--max-usd is required: the most this whole run may spend, in US dollars (a number above 0, at least one cent per search).')
  if (maxUsd > concurrency * MAX_USD_PER_SEARCH) return no(`--max-usd is at most US$${MAX_USD_PER_SEARCH} per search: US$${(concurrency * MAX_USD_PER_SEARCH).toFixed(2)} for ${concurrency}.`)

  const timeoutS = opts.has('timeout') ? Number(opts.get('timeout')) : 900
  if (!(timeoutS >= 1 && timeoutS <= 3600)) return no('--timeout must be a number of seconds from 1 to 3600.')
  const pollS = opts.has('poll') ? Number(opts.get('poll')) : 5
  if (!(pollS >= 1 && pollS <= 60)) return no('--poll must be a number of seconds from 1 to 60.')

  let entries: string[], where: string
  const file = opts.get('accounts')
  if (file) {
    const p = file.replace(/^~(?=\/|$)/, os.homedir())
    if (!existsSync(p)) return no('--accounts names a file that does not exist.')
    entries = readFileSync(p, 'utf8').split('\n').map(l => l.trim()); where = 'line'
  } else if (env.CAPACITY_PROBE_TOKENS?.trim()) { entries = env.CAPACITY_PROBE_TOKENS.split(/[,\s]+/); where = 'entry' }
  else return no('No test accounts: pass --accounts <file of session tokens, one per line> or set CAPACITY_PROBE_TOKENS.')
  const tokens: string[] = []
  for (const [i, e] of entries.entries()) {
    if (!e || e.startsWith('#')) continue
    if (!TOKEN.test(e)) return no(`--accounts ${where} ${i + 1} is not a session token (letters, digits and . _ ~ + / = - only).`)
    if (tokens.includes(e)) return no(`--accounts ${where} ${i + 1}: the same token appears twice; each search needs its own account.`)
    tokens.push(e)
  }
  if (tokens.length < concurrency) return no(`${concurrency} searches at once need ${concurrency} test accounts, and ${tokens.length} ${tokens.length === 1 ? 'token was' : 'tokens were'} given: the product allows one active search per workspace.`)

  return { target, production, concurrency, maxUsd, perSearchUsd, tokens: tokens.slice(0, concurrency), timeoutMs: timeoutS * 1000, pollMs: pollS * 1000,
    requestTimeoutMs: 30_000, out: opts.get('out')?.replace(/^~(?=\/|$)/, os.homedir()) ?? null, dry: flags.has('dry') }
}

type Counts = Record<string, number>
interface Stat { count: number; min: number | null; median: number | null; max: number | null }
export interface SearchResult {
  account: number                // 1..N in the order of the accounts file; never the token
  http_status: number | null     // of the start request; null when no answer came back
  start_ms: number | null        // how long the start request took to answer
  refused: string | null         // the product's refusal code, or http_<status>
  job: string | null             // first 8 characters of the search's id
  queued_ms: number | null       // from the start of the run until the search was seen out of the queue
  first_result_ms: number | null // ... until its first lead was seen (as fine as --poll). Today the product saves a search's leads when
                                 //     the search finishes, so this is close to complete_ms; it is earlier only if the product reports leads sooner
  complete_ms: number | null     // ... until it ended by itself
  outcome: string | null         // done / failed / cancelled / left_running / null (never started)
  lead_count: number | null      // the product's own count for the search; it includes leads held for review
  passed?: number                // of those, how many passed its checks, when it says
  model_usd: number | null       // what the product reported for it at the end, when it did
  recovered?: true               // its start got no answer; the search was found in the account's list afterwards
  error: string | null
}
export interface Summary {
  tool: 'capacity-probe'; started_at: string; target: string; production: boolean; concurrency: number
  max_usd: number; per_search_max_usd: number; brief: typeof BRIEF; timeout_s: number; poll_ms: number
  ended: 'completed' | 'timeout' | 'interrupted' | 'not_started'
  health: { http_status: number | null; commit: string | null; db: string | null } | null
  starts: { attempted: number; started: number; refused: number; errors: number; unknown: number }
  refusals_by_code: Counts; errors_by_kind: Counts
  http_status: { start: Counts; status: Counts; cancel: Counts; recover: Counts }
  outcomes: Counts; completed: number; cancelled: number; left_running: number
  leads_total: number; reported_model_usd: number | null
  unknown_start_accounts: number[]
  timing: { start_ms: Stat; queued_ms: Stat; first_result_ms: Stat; complete_ms: Stat }
  searches: SearchResult[]; notes: string[]
}

const bump = (c: Counts, k: string | number) => { c[k] = (c[k] ?? 0) + 1 }
const code = (v: unknown, status: number) => typeof v === 'string' && /^[a-z0-9_]{1,60}$/.test(v) ? v : `http_${status}`
const stat = (xs: (number | null)[]): Stat => {
  const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b)
  if (!v.length) return { count: 0, min: null, median: null, max: null }
  const mid = v.length >> 1
  return { count: v.length, min: v[0], median: v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2), max: v[v.length - 1] }
}

// Runs the plan against its target and returns the summary. `signal` is the interrupt (Ctrl-C): aborted, every search
// still open is cancelled and the summary is still returned.
export async function runProbe(plan: Plan, deps: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {}): Promise<Summary> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const t0 = Date.now()
  const since = () => Date.now() - t0
  const http = { start: {} as Counts, status: {} as Counts, cancel: {} as Counts, recover: {} as Counts }
  const errors: Counts = {}, refusals: Counts = {}
  const searches: SearchResult[] = plan.tokens.map((_, i) => ({ account: i + 1, http_status: null, start_ms: null, refused: null, job: null, queued_ms: null, first_result_ms: null, complete_ms: null, outcome: null, lead_count: null, model_usd: null, error: null }))
  const jobIds: (string | null)[] = plan.tokens.map(() => null)
  const unknown: number[] = []
  const notes: string[] = []

  // One request to the target as one account. The token goes in the cookie and nowhere else; an error is reduced to its
  // kind, so nothing a server or a network library says (which could repeat a header) reaches the summary.
  const call = async (kind: keyof typeof http | 'health', token: string | null, method: 'GET' | 'POST', route: string, body?: unknown, stop?: AbortSignal) => {
    try {
      const res = await fetchImpl(plan.target + route, { method, redirect: 'error', signal: stop ? AbortSignal.any([stop, AbortSignal.timeout(plan.requestTimeoutMs)]) : AbortSignal.timeout(plan.requestTimeoutMs),
        headers: { accept: 'application/json', ...(token ? { cookie: `dazl_session=${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      if (kind !== 'health') bump(http[kind], res.status)
      const json = await res.json().catch(() => null) as Record<string, unknown> | null
      return { status: res.status, json }
    } catch (e) {
      return { status: null, json: null, failure: stop?.aborted ? 'cut_short' : e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network' }
    }
  }
  const summary = (ended: Summary['ended'], health: Summary['health']): Summary => {
    const outcomes: Counts = {}
    for (const s of searches) if (s.outcome) bump(outcomes, s.outcome)
    const usd = searches.map(s => s.model_usd).filter((x): x is number => x !== null)
    return {
      tool: 'capacity-probe', started_at: new Date(t0).toISOString(), target: plan.target, production: plan.production, concurrency: plan.concurrency,
      max_usd: plan.maxUsd, per_search_max_usd: plan.perSearchUsd, brief: BRIEF, timeout_s: plan.timeoutMs / 1000, poll_ms: plan.pollMs, ended, health,
      starts: { attempted: ended === 'not_started' ? 0 : searches.length, started: jobIds.filter(Boolean).length, refused: searches.filter(s => s.refused).length,
        errors: searches.filter(s => s.http_status !== null && s.http_status >= 500).length, unknown: unknown.length },
      refusals_by_code: refusals, errors_by_kind: errors, http_status: http, outcomes,
      completed: searches.filter(s => s.complete_ms !== null).length, cancelled: outcomes.cancelled ?? 0, left_running: outcomes.left_running ?? 0,
      leads_total: searches.reduce((a, s) => a + (s.lead_count ?? 0), 0),
      reported_model_usd: usd.length ? Math.round(usd.reduce((a, b) => a + b, 0) * 10000) / 10000 : null,
      unknown_start_accounts: [...unknown].sort((a, b) => a - b),
      timing: { start_ms: stat(searches.map(s => s.start_ms)), queued_ms: stat(searches.map(s => s.queued_ms)), first_result_ms: stat(searches.map(s => s.first_result_ms)), complete_ms: stat(searches.map(s => s.complete_ms)) },
      searches, notes,
    }
  }

  // 1. The target must answer its health address before anything is started.
  const h = await call('health', null, 'GET', '/api/health')
  const health = { http_status: h.status, commit: typeof h.json?.commit === 'string' ? h.json.commit.slice(0, 40) : null, db: typeof h.json?.db === 'string' ? h.json.db.slice(0, 20) : null }
  // readiness judge v1 (ops/health-judge-vectors.json): 200, ok true and a full commit
  const ready = h.status === 200 && h.json?.ok === true && typeof h.json?.commit === 'string' && /^[0-9a-f]{40}$/.test(h.json.commit)
  if (!ready || deps.signal?.aborted) {
    notes.push(ready ? 'Interrupted before any search was started.' : 'The target did not answer /api/health as ready (200, ok true, a commit), so no search was started.')
    return summary('not_started', health)
  }

  // 2. Every start is sent in the same turn. They are NOT abandoned on an interrupt: an answer is the only way to learn
  //    a search's id, and without the id it could not be cancelled.
  const startBody = { query: BRIEF.query, offer: BRIEF.offer, budget: { max_usd: plan.perSearchUsd } }
  await Promise.all(plan.tokens.map(async (token, i) => {
    const s = searches[i], sent = Date.now()
    const r = await call('start', token, 'POST', '/api/scan', startBody)
    s.http_status = r.status
    if (r.status === null) { unknown.push(s.account); s.error = `start_${r.failure}`; bump(errors, s.error); return }
    s.start_ms = Date.now() - sent
    const id = r.json?.job_id
    if (r.status === 202 && typeof id === 'string' && JOB.test(id)) { jobIds[i] = id; s.job = id.slice(0, 8); return }
    if (r.status === 202) { unknown.push(s.account); s.error = 'start_no_job_id'; bump(errors, s.error); return }   // accepted, but which search is not known
    if (r.status >= 400 && r.status < 500) { s.refused = code(r.json?.error, r.status); bump(refusals, s.refused); return }
    s.error = `start_http_${r.status}`; bump(errors, s.error)
  }))
  // A start with no usable answer may still have created a search. The account's own list of searches says: one with this
  // run's request, created since the run began and not over, is this run's, and is watched and cancelled like the rest.
  await Promise.all([...unknown].map(async account => {
    const i = account - 1
    const r = await call('recover', plan.tokens[i], 'GET', '/api/scan/jobs')
    const jobs = r.status === 200 && Array.isArray(r.json?.jobs) ? r.json.jobs as { id?: unknown; query?: unknown; status?: unknown; created_at?: unknown }[] : null
    if (!jobs) { bump(errors, r.status === null ? `recover_${r.failure}` : `recover_http_${r.status}`); return }
    const mine = jobs.find(j => typeof j.id === 'string' && JOB.test(j.id) && j.query === BRIEF.query && Number(j.created_at) >= Math.floor(t0 / 1000) - 5 && (j.status === 'pending' || j.status === 'running'))
    if (!mine) return   // none listed yet: the request may still be on its way, so the account stays "unknown"
    unknown.splice(unknown.indexOf(account), 1)
    jobIds[i] = mine.id as string; searches[i].job = jobIds[i]!.slice(0, 8); searches[i].recovered = true
  }))
  if (unknown.length) notes.push(`No answer came back for the start of account ${unknown.join(', ')}, and no search of this run was found in its list: one may still appear there. Open those accounts and stop it by hand.`)

  // 3. Watch every started search until it ends, the timeout passes or the run is interrupted.
  const deadline = t0 + plan.timeoutMs
  const over = () => deps.signal?.aborted || Date.now() >= deadline
  // a status read still in flight at the timeout or on an interrupt is dropped, so the cancels are not kept waiting
  const cutShort = AbortSignal.any([AbortSignal.timeout(Math.max(1, deadline - Date.now())), ...(deps.signal ? [deps.signal] : [])])
  const wait = (ms: number) => new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); deps.signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, Math.max(0, Math.min(ms, deadline - Date.now())))
    deps.signal?.addEventListener('abort', done, { once: true })
  })
  const read = async (i: number, stop?: AbortSignal, after: 'watching' | 'cancelled' = 'watching'): Promise<boolean> => {   // true: the search has ended
    const s = searches[i]
    const r = await call('status', plan.tokens[i], 'GET', `/api/scan/status?job_id=${jobIds[i]}`, undefined, stop)
    if (r.status === null && r.failure === 'cut_short') return false
    if (r.status !== 200 || !r.json) { bump(errors, r.status === null ? `status_${r.failure}` : `status_http_${r.status}`); return false }
    const status = typeof r.json.status === 'string' ? r.json.status : ''
    const quality = r.json.quality as { passed?: unknown; needs_review?: unknown } | null
    const leads = Number(r.json.lead_count) || 0
    if (status && status !== 'pending' && s.queued_ms === null) s.queued_ms = since()
    if (leads > 0 && s.first_result_ms === null) s.first_result_ms = since()
    s.lead_count = leads
    if (quality && Number.isFinite(Number(quality.passed))) s.passed = Number(quality.passed)
    if (!ENDED.has(status)) return false
    const usd = (r.json.cost as { actual?: { model_usd?: unknown } } | null)?.actual?.model_usd
    if (typeof usd === 'number' && Number.isFinite(usd)) s.model_usd = usd
    if (after === 'cancelled') return true   // read only for what it cost: the outcome stays 'cancelled'
    if (typeof r.json.error === 'string') s.error = code(r.json.error, 200)
    s.outcome = status
    return true
  }
  await Promise.all(jobIds.map(async (id, i) => {
    if (!id) return
    while (!over()) {
      if (await read(i, cutShort)) { searches[i].complete_ms = since(); return }
      await wait(plan.pollMs)
    }
  }))

  // 4. Cut short: cancel every search this run started that has not ended, each as the account that started it.
  const open = jobIds.map((id, i) => ({ id, i })).filter(x => x.id && searches[x.i].outcome === null)
  await Promise.all(open.map(async ({ id, i }) => {
    const r = await call('cancel', plan.tokens[i], 'POST', '/api/scan/cancel', { job_id: id })
    if (r.status === 200) { searches[i].outcome = 'cancelled'; await read(i, undefined, 'cancelled'); return }
    bump(errors, r.status === null ? `cancel_${r.failure}` : `cancel_http_${r.status}`)
    // a refused cancel usually means the search had just ended: read it once more before calling it left running
    if (await read(i)) { searches[i].complete_ms = since(); return }
    searches[i].outcome = 'left_running'
  }))
  const left = searches.filter(s => s.outcome === 'left_running').map(s => s.account)
  if (left.length) notes.push(`The search of account ${left.join(', ')} could not be cancelled and may still be running. Stop it from that account.`)
  if (open.length) notes.push('A cancelled search starts no new steps, but a step already running may finish and be billed.')
  return summary(deps.signal?.aborted ? 'interrupted' : open.length ? 'timeout' : 'completed', health)
}

const isMain = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false } })()
if (isMain) {
  const plan = planProbe(process.argv.slice(2), process.env)
  if ('refuse' in plan) { console.error(plan.refuse); process.exit(2) }
  const line = `capacity-probe: ${plan.concurrency} searches at once against ${plan.target}${plan.production ? ' (PRODUCTION)' : ''}, model calls limited to US$${plan.maxUsd.toFixed(2)} in total (US$${plan.perSearchUsd.toFixed(2)} a search; the product's own caps bound the rest), cancelled after ${plan.timeoutMs / 1000}s, ${plan.tokens.length} test accounts loaded`
  console.log(line)
  if (plan.dry) { console.log('--dry: nothing was sent.'); process.exit(0) }
  const stop = new AbortController()
  let asked = false
  // Ctrl-C, a plain kill and a closed terminal all end the run the same way: everything it started is cancelled first.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => {
    if (asked) process.exit(130)   // asked twice: leave now
    asked = true
    console.error('Interrupted: cancelling every search this run started (interrupt again to leave without waiting, which can leave searches running)...')
    stop.abort()
  })
  // the summary's place is made and checked BEFORE anything is started: money is not spent on a run that cannot be written down
  const out = path.resolve(plan.out ?? path.join(import.meta.dirname, '..', '..', '..', 'capacity-probe-results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`))
  try { mkdirSync(path.dirname(out), { recursive: true }); writeFileSync(out, '{"tool":"capacity-probe","ended":"running"}\n', { mode: 0o600 }) }
  catch { console.error('--out cannot be written there. Not running.'); process.exit(2) }
  const sum = await runProbe(plan, { signal: stop.signal })
  try { writeFileSync(out, JSON.stringify(sum, null, 2) + '\n', { mode: 0o600 }) }
  catch { console.log(JSON.stringify(sum)) }   // the file went away during the run: the summary is still not lost
  const ms = (s: Stat) => s.count ? `${s.min}/${s.median}/${s.max} ms (min/median/max of ${s.count})` : 'none'
  console.log(`ended: ${sum.ended}; started ${sum.starts.started} of ${sum.starts.attempted}, refused ${sum.starts.refused} ${JSON.stringify(sum.refusals_by_code)}, errors ${JSON.stringify(sum.errors_by_kind)}`)
  console.log(`left the queue: ${ms(sum.timing.queued_ms)}; first lead: ${ms(sum.timing.first_result_ms)}; ended: ${ms(sum.timing.complete_ms)}`)
  console.log(`outcomes ${JSON.stringify(sum.outcomes)}; leads ${sum.leads_total}; reported model cost ${sum.reported_model_usd === null ? 'not reported' : `US$${sum.reported_model_usd}`}`)
  for (const n of sum.notes) console.error(`note: ${n}`)
  console.error(`written: ${out}`)
  process.exit(sum.ended === 'completed' && sum.left_running === 0 && sum.starts.unknown === 0 ? 0 : 1)
}
