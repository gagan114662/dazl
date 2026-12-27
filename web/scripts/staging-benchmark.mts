// Operator-only: run reviewed prebuilt staging revisions against disposable workspaces on a machine signed in to a Claude subscription.
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { saveKey } from '../lib/llm/key-store.ts'
import { CLAUDE_EFFORT, CLAUDE_MODEL, claudeTurn, subscriptionLogin } from './claude-local.mts'
import { personalTransport } from './codex-local.mts'
import { sellerLineFor, spentUsd } from './matrix-run.mts'
import { measureCase, type MatrixCase, type MatrixThresholds } from './matrix-score.mts'

const exec = promisify(execFile)
const repo = resolve(import.meta.dirname, '../..')
const publicBase = 'https://staging.dazl.ai'
const timeoutS = 1200
const limits = { DAZL_DISCOVER_SEARCHES: '6', DAZL_DISCOVER_FETCHES: '15', DAZL_DISCOVER_ENRICH_SEARCHES: '12', DAZL_DISCOVER_ENRICH_FETCHES: '8' }
const tenant = 'staging-benchmark'
const sha = (s: string) => /^[a-f0-9]{40}$/.test(s)
const interrupted = new AbortController()
process.once('SIGINT', () => interrupted.abort())
process.once('SIGTERM', () => interrupted.abort())

class Refusal extends Error {}

// NEVER-AGAIN #1: nothing installs or builds on the production and staging box, and this runner runs npm ci. These are the box paths
// ops/staging/deploy.sh checks for; DAZL_BOX_MARKERS can only add paths to them, never remove one.
const boxMarkers = ['/usr/local/lib/dazl-prod', '/usr/local/lib/dazl-staging/pull-prebuilt.sh', '/etc/dazl-staging', '/var/lib/dazl-staging-deploy', '/srv/dazl-prod', '/srv/dazl-staging']
const onDazlBox = () => [...boxMarkers, ...(process.env.DAZL_BOX_MARKERS ?? '').split(/\s+/).filter(Boolean)].some(path => existsSync(path))

async function requestBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    length += chunk.length
    if (length > 64 * 1024) throw new Refusal('bridge_request_too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function bridge(transport: ReturnType<typeof personalTransport>, signal: AbortSignal) {
  const searchPath = '/' + randomBytes(24).toString('hex')
  const server = createServer(async (req, res) => {
    const close = new AbortController()
    res.once('close', () => close.abort())
    try {
      const path = req.url ?? ''
      const model = path === '/health' || path === '/api/hermes/analyze'
      const search = path === searchPath + '/' || path === searchPath + '/search'
      if ((!model && !search) || req.headers.origin || req.headers['sec-fetch-site'] ||
          (model && req.headers.authorization !== `Bearer ${transport.env.DAZL_HERMES_GATEWAY_TOKEN}`)) {
        res.writeHead(404).end()
        return
      }
      const endpoint = model ? transport.env.HERMES_GATEWAY_URL + path : transport.env.HERMES_SEARCH_URL + path.slice(searchPath.length)
      const headers = { 'content-type': 'application/json', authorization: String(req.headers.authorization ?? '') }
      const response = await transport.send(endpoint, { method: req.method, headers, body: req.method === 'POST' ? await requestBody(req) : undefined, signal: AbortSignal.any([signal, close.signal]) })
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(await response.text())
    } catch { if (!res.destroyed) res.writeHead(502).end() }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Refusal('bridge_not_listening')
  const base = `http://127.0.0.1:${address.port}`
  return { env: { ...transport.env, HERMES_GATEWAY_URL: base, HERMES_SEARCH_URL: base + searchPath },
    close: () => { server.close(); server.closeAllConnections() } }
}

async function cleanStop(proc: ChildProcess) {
  if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return
  const stopped = once(proc, 'exit')
  proc.kill()
  const timer = setTimeout(() => proc.kill('SIGKILL'), 5000)
  try { await stopped } finally { clearTimeout(timer) }
}

async function artifact(root: string, commit: string, bundle: string, env: NodeJS.ProcessEnv) {
  const archive = resolve(bundle, 'staging-app.tgz')
  const expected = (await readFile(resolve(bundle, 'staging-app.tgz.sha256'), 'utf8')).trim()
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(archive)) hash.update(chunk)
  if (expected !== `${hash.digest('hex')}  staging-app.tgz`) throw new Refusal('artifact_checksum_mismatch')
  const listing = await exec('tar', ['-tvzf', archive], { env, maxBuffer: 16 * 1024 * 1024 })
  const entries = await exec('tar', ['-tzf', archive], { env, maxBuffer: 16 * 1024 * 1024 })
  if (listing.stdout.trimEnd().split('\n').some(line => !/^[-d]/.test(line)) ||
      entries.stdout.trimEnd().split('\n').some(name => !/^(?:\.build-commit|\.next(?:\/.*)?)$/.test(name) || name.split('/').includes('..')))
    throw new Refusal('invalid_artifact_contents')
  await mkdir(root)
  const snapshot = join(root, 'source.tar')
  await exec('git', ['archive', '--output', snapshot, commit, 'web'], { cwd: repo, env })
  await exec('tar', ['-xf', snapshot, '-C', root], { env })
  await rm(snapshot)
  const cwd = join(root, 'web')
  if ((await readdir(cwd)).some(name => /^\.env(?:$|\.)/.test(name))) throw new Refusal('dotenv_not_allowed')
  await exec('tar', ['-xzf', archive, '-C', cwd], { env })
  if ((await readFile(join(cwd, '.build-commit'), 'utf8')).trim() !== commit) throw new Refusal('artifact_commit_mismatch')
  await exec('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], { cwd, env, signal: interrupted.signal })
  await exec(process.execPath, [join(repo, 'ops/staging-benchmark-links.mjs'), 'restore', cwd], { env, signal: interrupted.signal })
  return cwd
}

async function runCase(cwd: string, commit: string, entry: MatrixCase, cap: number, version: string, work: string, env: NodeJS.ProcessEnv) {
  const local = await mkdtemp(join(work, 'case-'))
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutS * 1000), interrupted.signal])
  const turn = claudeTurn(undefined, version)
  const transport = personalTransport(async (...args) => {
    try { return await turn(...args) }
    catch (error) {
      // A child error cannot prove Claude did not consume the turn, so the shared transport must not retry it.
      if (error instanceof Error && error.message === 'codex_turn_failed') throw new Error('codex_incomplete')
      throw error
    }
  })
  const gateway = await bridge(transport, signal)
  let proc: ChildProcess | undefined
  let db: Database.Database | undefined
  try {
    const listener = createServer().listen(0, '127.0.0.1')
    await once(listener, 'listening')
    const addr = listener.address()
    if (!addr || typeof addr === 'string') throw new Refusal('staging_not_listening')
    await promisify(listener.close.bind(listener))()
    const base = `http://127.0.0.1:${addr.port}`
    const dbPath = join(local, 'app.db'), master = randomBytes(32)
    proc = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(addr.port)], { cwd, stdio: 'ignore',
      env: { ...env, HOME: local, NODE_ENV: 'production', DAZL_ENV: 'staging', PUBLIC_BASE_URL: publicBase, DB_PATH: dbPath,
        DAZL_MASTER_KEY: master.toString('base64'), STRIPE_SECRET_KEY: 'sk_test_stagingbenchmark', STRIPE_WEBHOOK_SECRET: 'whsec_stagingbenchmark',
        STRIPE_PRICE_PRO: 'price_stagingbenchmark', DAZL_CHATGPT_TEST_USERS: tenant, TINYFISH_ENABLED: '0', NEWS_SEARCH_ENABLED: '0',
        EMAIL_GUESS_ENABLED: '0', ...gateway.env, ...limits } })
    const processExit = once(proc, 'exit').then(() => { throw new Refusal('staging_exited') })
    // Observe the child immediately, including when a later request fails first.
    void processExit.catch(() => {})
    const get = (url: string, init?: RequestInit) => fetch(base + url, { redirect: 'error', ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
    const health = await Promise.race([processExit, (async () => {
      for (let i = 0; i < 60; i++) {
        const ready = await get('/api/ready').catch(() => null)
        if (ready?.ok) return get('/api/health/live')
        signal.throwIfAborted()
        await delay(500, undefined, { signal })
      }
      throw new Refusal('staging_not_ready')
    })()])
    const live = await health.json()
    if (!health.ok || live.ok !== true || live.commit !== commit || live.db !== 'sqlite') throw new Refusal('wrong_running_revision')

    db = new Database(dbPath, { fileMustExist: true })
    const token = randomBytes(32).toString('hex'), now = Math.floor(Date.now() / 1000)
    db.prepare('INSERT INTO users (id,email,password_hash,salt,sells,email_verified_at) VALUES (?,?,?,?,?,?)')
      .run(tenant, 'benchmark@staging.dazl.test', 'disabled', 'disabled', sellerLineFor(entry), now)
    db.prepare('INSERT INTO sessions (id,user_id,expires_at,authed_at) VALUES (?,?,?,?)')
      .run(createHash('sha256').update(token).digest('hex'), tenant, now + timeoutS + 60, now)
    // The existing scan admission expects a stored vendor. This disposable marker cannot authenticate with any provider.
    saveKey(db, tenant, 'anthropic', 'subscription-link', master)
    const headers = { cookie: `dazl_session=${token}`, 'content-type': 'application/json', origin: base, 'sec-fetch-site': 'same-origin' }
    const started = Date.now()
    const response = await get('/api/scan', { method: 'POST', headers, body: JSON.stringify({ query: entry.query, offer: entry.offer ?? entry.seller,
      budget: { max_usd: cap, paid_fallback: false, credit_enrichment: false } }) })
    if (!response.ok) throw new Refusal(`scan_admission_http_${response.status}`)
    const { job_id: job } = await response.json()
    if (typeof job !== 'string' || !/^[a-f0-9]{24}$/.test(job)) throw new Refusal('scan_job_missing')
    for (;;) {
      signal.throwIfAborted()
      if (transport.stopped()) throw new Refusal((transport.reason() ?? 'codex_stopped').replace(/^codex_/, 'claude_'))
      const reading = await Promise.race([processExit, get(`/api/scan/status?job_id=${job}`, { headers })])
      if (!reading.ok) throw new Refusal(`scan_status_http_${reading.status}`)
      const state = await reading.json()
      if (['pending', 'running', 'enriching'].includes(state.status)) { await delay(1000, undefined, { signal }); continue }
      const usage = transport.usage()
      if (state.status !== 'done' || state.error || state.enrichment?.state === 'interrupted' || state.capacity_note ||
          state.outcome?.partial || !['leads', 'review_only', 'all_dropped', 'none_extracted', 'zero_match'].includes(state.outcome?.kind) ||
          state.pipeline_diagnostic?.stop_hint || state.attempts !== 1 || transport.stopped() || !usage.search_turns || !usage.model_turns)
        throw new Refusal('incomplete_scan')
      const spend = db.prepare(`SELECT COUNT(*) AS calls, SUM(CASE WHEN status = 'settled' AND actual_usd IS NOT NULL THEN 1 ELSE 0 END) AS settled
        FROM scan_spend_calls WHERE scan_job_id = ?`).get(job) as { calls: number; settled: number | null }
      const modelUse = turn.report()
      if (!spend.calls || spend.calls !== spend.settled || modelUse.unpriced_turns) throw new Refusal('unsettled_or_refused_spend')
      const usd = spentUsd(db, job)
      if (usd > cap) throw new Refusal('scan_over_cap')
      const { candidates, leads, ready, domain_pct, named_pct, dated_pct } = measureCase(db, tenant, job, entry)
      console.log(JSON.stringify({ commit, case: entry.id, status: 'done', candidates, leads, ready, domain_pct, named_pct, dated_pct,
        seconds: Math.round((Date.now() - started) / 1000), usd, settled_calls: spend.settled, ...usage, ...modelUse }))
      return
    }
  } catch (error) {
    console.log(JSON.stringify({ commit, case: entry.id, status: 'INCOMPLETE', reason: error instanceof Refusal ? error.message : signal.aborted ? 'interrupted_or_timed_out' : 'runtime_error', ...transport.usage() }))
    throw new Refusal('pair_incomplete')
  } finally {
    transport.cancel()
    gateway.close()
    db?.close()
    if (proc) await cleanStop(proc)
    await rm(local, { recursive: true, force: true })
  }
}

async function main() {
  const [base, candidate, baseBundle, candidateBundle, ids] = process.argv.slice(2)
  if (process.env.CI || process.env.GITHUB_ACTIONS || !base || !candidate || !sha(base) || !sha(candidate) || base === candidate || !baseBundle || !candidateBundle || !ids || process.argv.length !== 7)
    throw new Refusal('usage, never in CI: staging-benchmark.mts BASE_SHA PR_SHA BASE_ARTIFACT PR_ARTIFACT CASE_ID[,CASE_ID...]')
  if (onDazlBox()) throw new Refusal('refused_on_dazl_box: run the matched staging benchmark on another Linux server or a Mac')
  const source = await readFile(join(repo, 'bench/prompts.json'), 'utf8')
  const plan = JSON.parse(source) as { cases: MatrixCase[]; thresholds: MatrixThresholds }
  const selected = ids.split(',')
  const cases = selected.map(id => plan.cases.find(entry => entry.id === id))
  const cap = Math.min(1, plan.thresholds.per_case_confirm_cap_usd)
  if (cases.some(c => !c) || new Set(selected).size !== selected.length || !(cap > 0)) throw new Refusal('invalid_case_selection')
  const { version } = await subscriptionLogin().catch(() => { throw new Refusal('claude_subscription_login_unavailable') })
  const work = await mkdtemp(join(tmpdir(), 'dazl-staging-benchmark-'))
  try {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: work, TMPDIR: work, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1' }
    const before = await artifact(join(work, 'base'), base, baseBundle, env)
    const after = await artifact(join(work, 'candidate'), candidate, candidateBundle, env)
    console.log(JSON.stringify({ base, candidate, environment: 'staging', provider: 'claude', mode: 'claude-cli', cli_version: version,
      model: CLAUDE_MODEL, effort: CLAUDE_EFFORT, prompt_set: createHash('sha256').update(source).digest('hex'), cases: selected, cap_usd: cap,
      timeout_s: timeoutS, limits }))
    for (const entry of cases as MatrixCase[]) {
      await runCase(before, base, entry, cap, version, work, env)
      await runCase(after, candidate, entry, cap, version, work, env)
    }
    console.log(JSON.stringify({ base, candidate, completed_cases_per_side: cases.length, status: 'complete' }))
  } finally { await rm(work, { recursive: true, force: true }) }
}

main().catch(error => { console.error(error instanceof Refusal ? error.message : 'staging benchmark setup failed'); process.exitCode = 1 })
