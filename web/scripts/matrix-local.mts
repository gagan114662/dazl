// LOCAL location x category matrix (#1099 root cause 7): runs the matrix's 8 cases (default ../scorecard/matrix.json) through the
// REAL scan pipeline on this PC, against real search and fetch, on a throwaway in-memory store, and prints a table of the same
// columns Hermes's staging matrix prints: candidates, leads, ready, named %, email %, dated %, place+category %, seconds, US$,
// PASS/FAIL. The DEFINITIONS differ in places (see the footer the table prints), so compare a local row with a local row: run it
// BEFORE a change and AFTER it, and show both in the PR.
//
//   cd web && npm run matrix:local -- [--cases toronto-dental,berlin-fintech] [--contacts] [--apollo-budget N] [--dry] [--json] [--timeout 300]
//        [--cap 0.50] [--env-file ~/.config/hermes/dazl_matrix.env] [--matrix path/to/matrix.json] [--out dir]
//
// --claude runs every model and web-search turn through `claude -p` on the operator's claude.ai subscription (scripts/claude-local.mts).
// --chatgpt uses the operator's Codex gateway and search service, without model keys or paid contact passes.
// Keys (never printed, never stored; the in-memory store dies with the process). Same ones the staging scans use:
//   TINYFISH_API_KEY                         search and fetch; without it scans fall back to model web search, which no cap bounds: refused
//   MATRIX_ANTHROPIC_KEY                     the model key (then SCOREBOARD_ANTHROPIC_KEY, then DAZL_TRIAL_ANTHROPIC_KEY)
//   TINYFISH_SEARCHES_PER_SCAN, TINYFISH_FETCHES_PER_SCAN, SITECRAWL_ENABLED, NEWS_SEARCH_ENABLED, EMAIL_GUESS_ENABLED and any
//   other scan knob: the staging values, so a local scan behaves like a staging scan
// --env-file reads KEY=VALUE lines into the environment BEFORE the pipeline loads (a non-empty value already in the environment wins).
// --contacts: run WITHOUT a run dollar limit on the job, as Hermes's staging matrix does, so the paid contact pass (the tenant's
// PDL key: MATRIX_PDL_KEY, saved for each case when set) runs and named % / email % can include its
// contacts. Without --contacts every case carries a run budget, which switches that pass OFF (the table says which mode ran).
// In --contacts mode the cap is the scan spend ledger's per-scan cap (DAZL_SCAN_CAP_CAD, set by this script to the case cap and
// checked before every paid call), and the runner also stops the job when its recorded spend reaches the cap.
// Cost cap: US$1.00 per case (--cap lowers it, never raises it): the case's own run budget (max_usd), enforced by the scan spend
// ledger before every paid call; the table prints what each case cost. TinyFish calls are priced at US$0 while dazl's own daily
// counters stay inside TinyFish's free allowance, so the US$ column leaves TinyFish out (the table says so).
// Exit 0 prints the table; exit 2 means refused at preflight; exit 1 means a case crashed, spend needs reconciliation or a case exceeded its cap.
import { randomBytes } from 'node:crypto'
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { RunDeps, runJob } from '../lib/scan/runner.ts'
import type { CaseResult, MatrixCase, MatrixThresholds } from './matrix-score.mts'
import { parseEnvFile } from './matrix-env.mts'   // no pipeline import: the env file is read before the pipeline loads

const argv = process.argv.slice(2)
const flag = (n: string) => argv.includes(`--${n}`)
const opt = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined }
const root = path.resolve(import.meta.dirname, '..', '..')
const expand = (p: string) => p.replace(/^~(?=\/|$)/, os.homedir())
const refuse = (msg: string): never => { console.error(msg); process.exit(2) }

// npm run bench defaults to the personal CLI. --chatgpt explicitly chooses the private remote gateway.
// --claude replaces it with the Claude CLI. A run in one mode never compares with a run in another, so the report names the mode.
const localClaude = flag('claude')
const localCodex = flag('codex') && !flag('chatgpt') && !localClaude
const localCli = localCodex || localClaude
const chatgpt = localCli || flag('chatgpt')
if (localClaude && flag('chatgpt')) refuse('Choose one of --claude and --chatgpt.')
if (flag('luna') && !localCodex) refuse('Luna requires the signed-in local Codex route.')
if (localCli && (flag('env-file') || process.env.MATRIX_ENV_FILE || process.env.CI || process.env.DATABASE_URL ||
    flag('contacts') || flag('apollo-budget') || flag('apollo-plan-db') || flag('apollo-plan-input'))) {
  refuse('A local CLI run needs a private shell without env files, CI, external databases or contact passes.')
}
const envFile = opt('env-file') ?? process.env.MATRIX_ENV_FILE
if (envFile) {
  const p = expand(envFile)
  if (!existsSync(p)) refuse(`--env-file ${p} does not exist. Not running.`)
  for (const [k, v] of Object.entries(parseEnvFile(readFileSync(p, 'utf8')))) if (!process.env[k]) process.env[k] = v
}

const engine = 'old'   // the research engine was deleted (#1393); one engine is left
if (opt('engine') !== undefined && opt('engine') !== 'old') refuse(`--engine: only the one engine is left (the research engine was deleted, #1393). Not running.`)

const matrixPath = expand(opt('matrix') ?? process.env.MATRIX_FILE ?? path.join(root, '..', 'scorecard', 'matrix.json'))
if (!existsSync(matrixPath)) refuse(`matrix file ${matrixPath} not found (set --matrix or MATRIX_FILE). Not running.`)
const matrix = JSON.parse(readFileSync(matrixPath, 'utf8')) as { thresholds: MatrixThresholds; cases: MatrixCase[] }
const only = opt('cases')?.split(',').map(s => s.trim()).filter(Boolean)
const cases = matrix.cases.filter(c => !only || only.includes(c.id))
if (only) for (const id of only) if (!matrix.cases.some(c => c.id === id)) refuse(`unknown case "${id}"; the matrix has: ${matrix.cases.map(c => c.id).join(', ')}`)
if (cases.length === 0) refuse('no cases to run. Not running.')
const HARD_CAP = 1   // the owner's cap per prompt (launch brief, 2026-11-22); --cap and the matrix file can only lower it
const capReq = opt('cap') === undefined ? HARD_CAP : Number(opt('cap'))
const fileCap = Number(matrix.thresholds?.per_case_confirm_cap_usd ?? HARD_CAP)
const cap = Math.min(capReq, fileCap, HARD_CAP)
if (!(cap > 0 && cap <= HARD_CAP)) refuse(`the per-case cap must be a number above 0 and at most US$${HARD_CAP} (--cap ${opt('cap') ?? '-'}, matrix file ${matrix.thresholds?.per_case_confirm_cap_usd ?? '-'}). Not running.`)
// A CLI turn takes seconds and a search runs many of them in sequence, so a plan run gets longer than a keyed one.
const timeoutS = Number(opt('timeout') ?? (localCli ? 1200 : 300))
if (!Number.isFinite(timeoutS) || timeoutS <= 0) refuse('--timeout must be a number of seconds above 0. Not running.')
const thresholds: MatrixThresholds = { ...matrix.thresholds, per_case_confirm_cap_usd: cap }

const anthropic = chatgpt ? '' : (process.env.MATRIX_ANTHROPIC_KEY || process.env.SCOREBOARD_ANTHROPIC_KEY || process.env.DAZL_TRIAL_ANTHROPIC_KEY || '').trim()
const tinyfish = chatgpt ? '' : (process.env.TINYFISH_API_KEY || '').trim()
const commit = (() => { try { return execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim() } catch { return 'unknown' } })()
const date = new Date().toISOString().slice(0, 16).replace('T', ' ')

const contacts = flag('contacts')

if (chatgpt && (contacts || process.env.DATABASE_URL)) refuse('ChatGPT QA requires the isolated local store and no contact pass.')
const { chatgptRoute, chatgptReady, subscriptionOnly } = await import('./matrix-chatgpt.mts')
let personal: ReturnType<typeof import('./codex-local.mts').personalTransport> | undefined
let planLimits: Record<string, string> | undefined
if (localCli) {
  const { PLAN_SEARCH_LIMITS } = await import('./codex-local.mts')
  planLimits = Object.fromEntries(Object.entries(PLAN_SEARCH_LIMITS).map(([k, v]) => [k, process.env[k] ||= v]))
}
const turnCeiling = opt('turns') === undefined ? undefined : Number(opt('turns'))
if (turnCeiling !== undefined && !(Number.isInteger(turnCeiling) && turnCeiling > 0)) refuse('--turns must be a whole number above 0. Not running.')
if (localCodex) {
  const { signedIn, loginFailure, cliTurn, personalTransport } = await import('./codex-local.mts')
  if (!await signedIn().catch(error => refuse(loginFailure(error)))) refuse('Sign in to Codex with ChatGPT. No API fallback.')
  try {
    personal = personalTransport(cliTurn(flag('luna')), turnCeiling)
    Object.assign(process.env, personal.env)
  } catch { refuse('Local Codex requires Python 3 and the Dazl completion schemas.') }
  console.error('Private Codex CLI · ChatGPT login · no provider keys or paid contact passes')
}
let claude: { version: string; turn: ReturnType<typeof import('./claude-local.mts').claudeTurn>; model: string; effort: string } | undefined
if (localClaude) {
  const { subscriptionLogin, claudeTurn, CLAUDE_MODEL, CLAUDE_EFFORT } = await import('./claude-local.mts')
  const { personalTransport } = await import('./codex-local.mts')
  const login = await subscriptionLogin().catch((error: Error) => refuse(error.message))
  try { claude = { version: login.version, turn: claudeTurn(undefined, login.version), model: CLAUDE_MODEL, effort: CLAUDE_EFFORT } }
  catch { refuse('The Claude CLI run requires Python 3 and the Dazl completion schemas.') }
  personal = personalTransport(claude!.turn, turnCeiling)
  Object.assign(process.env, personal.env)
  console.error(`claude-cli · ${CLAUDE_MODEL} · Claude Code ${login.version} · claude.ai ${login.plan} subscription · no API keys or paid contact passes`)
}
// The shared transport's stop codes, named for the CLI that ran.
const cliCode = (code: string) => localClaude ? code.replace(/^codex_/, 'claude_') : code
const route = chatgpt ? chatgptRoute(process.env) : null
if (chatgpt) {
  process.env.DAZL_HERMES_SEARCH = '1'
  delete process.env.DAZL_CHATGPT_TEST_USERS
  for (const key of ['ANTHROPIC_API_KEY', 'MATRIX_ANTHROPIC_KEY', 'SCOREBOARD_ANTHROPIC_KEY', 'DAZL_TRIAL_ANTHROPIC_KEY', 'TINYFISH_API_KEY']) delete process.env[key]
}
const requestedApolloBudget = opt('apollo-budget') ?? ''
let apolloBudget = 0
if (flag('apollo-budget')) {
  if (!contacts) refuse('--apollo-budget requires --contacts. Not running.')
  const requested = Number(requestedApolloBudget)
  if (!/^[0-9]+$/.test(requestedApolloBudget) || !Number.isSafeInteger(requested) || requested < 1) {
    refuse('--apollo-budget must be a positive whole number. Not running.')
  }
  const { apolloCreditCap, APOLLO_PILOT_MAX_CREDITS } = await import('../lib/enrich/apollo-credit-ledger.ts')
  const operatorApolloCap = apolloCreditCap(process.env)
  if (!operatorApolloCap) {
    refuse(`--apollo-budget requires APOLLO_CREDIT_CAP from 1 to ${APOLLO_PILOT_MAX_CREDITS}. Not running.`)
  }
  apolloBudget = Math.min(requested, operatorApolloCap)
}
const evidenceOutput = flag('apollo-evidence-out') ? opt('apollo-evidence-out') ?? '' : null
if (evidenceOutput !== null && (!evidenceOutput || !apolloBudget || flag('dry') || cases.length !== 1)) {
  refuse('Apollo evidence export requires one non-dry case, --contacts and --apollo-budget. Not running.')
}
if (evidenceOutput && existsSync(expand(evidenceOutput))) refuse('Apollo evidence output already exists. Not running.')
process.env.APOLLO_CREDIT_CAP = String(apolloBudget)
const pdlKey = (process.env.MATRIX_PDL_KEY || '').trim()
if (flag('apollo-plan-db') || flag('apollo-plan-input')) {
  const dbPath = opt('apollo-plan-db') ?? ''
  const inputPath = opt('apollo-plan-input') ?? ''
  if (!flag('dry') || !apolloBudget || !dbPath || !inputPath) {
    refuse('Apollo planning requires --dry, --contacts, --apollo-budget, --apollo-plan-db and --apollo-plan-input.')
  }
  try {
    const { default: Database } = await import('better-sqlite3')
    const { planApolloBuyerMatches } = await import('../lib/enrich/apollo-ready-match.ts')
    const snapshot = JSON.parse(readFileSync(expand(inputPath), 'utf8')) as {
      complete: true
      tenantId: string
      scanId: string
      scanLimit: number
      candidates: Parameters<typeof planApolloBuyerMatches>[2]
    }
    if (snapshot.complete !== true || typeof snapshot.tenantId !== 'string' || !snapshot.tenantId ||
      typeof snapshot.scanId !== 'string' || !snapshot.scanId ||
      !Number.isSafeInteger(snapshot.scanLimit) || snapshot.scanLimit < 1 ||
      !Array.isArray(snapshot.candidates) || snapshot.candidates.some(({ leadId, evidence }) =>
        typeof leadId !== 'string' || !leadId || !evidence ||
        typeof evidence.dayVerified !== 'boolean' || typeof evidence.otherwiseReady !== 'boolean')) {
      throw new Error('invalid evidence snapshot')
    }
    const ledger = new Database(expand(dbPath), { readonly: true, fileMustExist: true })
    try {
      const planned = await planApolloBuyerMatches(ledger, snapshot.tenantId, snapshot.candidates,
        { id: snapshot.scanId, limit: snapshot.scanLimit })
      console.log(`Apollo calls planned: ${planned.length} (saved scan evidence; no calls made)`)
    } finally { ledger.close() }
  } catch {
    refuse('Unable to read the Apollo evidence snapshot or credit ledger. Not running.')
  }
  process.exit(0)
}

if (flag('dry')) {
  // no network, no model call, nothing created: the plan and what is missing
  console.log(`engine: ${engine}`)
  console.log(`matrix:local --dry @ ${commit}: ${cases.length} case(s) from ${matrixPath}, cap US$${cap.toFixed(2)} each (total at most US$${(cap * cases.length).toFixed(2)}), timeout ${timeoutS}s each`)
  for (const c of cases) console.log(`  ${c.id.padEnd(24)} ${c.query}`)
  const knobs = ['TINYFISH_SEARCHES_PER_SCAN', 'TINYFISH_FETCHES_PER_SCAN', 'SITECRAWL_ENABLED', 'NEWS_SEARCH_ENABLED', 'EMAIL_GUESS_ENABLED']
  if (claude) console.log(`claude-cli ready: ${claude.model}, Claude Code ${claude.version} (login checked, no model call)`)
  else if (chatgpt) console.log(route ? 'ChatGPT QA configured (offline check)' : 'ChatGPT QA needs HERMES_GATEWAY_URL, DAZL_HERMES_GATEWAY_TOKEN and HERMES_SEARCH_URL')
  else console.log(`keys: TINYFISH_API_KEY ${tinyfish ? 'set' : 'MISSING'}; Anthropic key ${anthropic ? 'set' : 'MISSING'} (MATRIX_ANTHROPIC_KEY / SCOREBOARD_ANTHROPIC_KEY / DAZL_TRIAL_ANTHROPIC_KEY)`)
  console.log(`mode: ${contacts ? `--contacts (no run dollar limit; contact pass on; PDL key ${pdlKey ? 'set' : 'MISSING'}, ${apolloBudget ? `Apollo budget ${apolloBudget}` : 'Apollo off'})` : 'run budget per case (paid contact pass OFF; use --contacts to measure it)'}`)
  console.log(`staging knobs: ${knobs.map(k => `${k}=${process.env[k] === undefined ? 'unset' : 'set'}`).join(' ')}`)
  process.exit((chatgpt ? route : anthropic && tinyfish) ? 0 : 2)
}
let unexpectedModel = false
if (chatgpt) {
  const configured = route ?? refuse('ChatGPT QA gateway and search service must be configured. No model calls made.')
  const transport = personal?.send ?? fetch
  if (!await chatgptReady(configured, transport)) refuse('ChatGPT QA or search service unavailable. No model calls made.')
  globalThis.fetch = subscriptionOnly(configured, transport, () => { unexpectedModel = true })
}
if (!chatgpt && !anthropic) refuse('No model key: set MATRIX_ANTHROPIC_KEY (or SCOREBOARD_ANTHROPIC_KEY / DAZL_TRIAL_ANTHROPIC_KEY), or pass --env-file. Not running.')
if (!chatgpt && !tinyfish) refuse('TINYFISH_API_KEY is required: without it the scans use the model web search, which no cap can bound. Not running.')

if (!chatgpt && process.env.DAZL_HERMES_SEARCH !== '1') {
  // Match Node fetch's OS resolver, including operator host overrides.
  const { lookup } = await import('node:dns/promises')
  const { resolvePublic } = await import('../lib/net/public-fetch.ts')
  if (!await resolvePublic('api.anthropic.com', host => lookup(host, { all: true }))) {
    refuse('Direct model route unavailable. Configure --chatgpt for private subscription QA.')
  }
}

// the pipeline loads only now, so knobs read at import time (timeouts, crawl budgets, scan age) see the env file
const master = randomBytes(32)
process.env.DAZL_MASTER_KEY = master.toString('base64')
const { default: Database } = await import('better-sqlite3')
const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
const { saveKey } = await import('../lib/llm/key-store.ts')
if (contacts) {
  // the ledger's own per-scan cap, in its own unit (CAD at its floor rate of 1.50 per USD): cap US$ x 1.5
  process.env.DAZL_SCAN_CAP_CAD = (cap * 1.5).toFixed(4)
  delete process.env.DAZL_SCAN_CAP_FX_CAD_PER_USD
}
const { runCase, runMatrixCases } = await import('./matrix-run.mts')
const { matrixTable } = await import('./matrix-score.mts')

const db = new Database(':memory:')
migrateAllSqlite(db)   // every table the app's own scan store has, so no pipeline step fails on a missing table
const tenantOf = (c: MatrixCase) => chatgpt ? 'private-matrix-' + cases.indexOf(c) : `matrix-${c.id}`
// claimKeyedJob needs a tenant row. The isolated store gets an inert marker, never a real provider key.
for (const c of cases) saveKey(db, tenantOf(c), 'anthropic', chatgpt ? 'subscription-link' : anthropic, master)
const savedContactKeys: string[] = []
if (contacts) {
  const { saveCredential } = await import('../lib/connectors/store.ts')
  const { ENRICH_PDL } = await import('../lib/enrich/index.ts')
  if (pdlKey) {
    for (const c of cases) saveCredential(db, tenantOf(c), ENRICH_PDL, pdlKey, master)
    savedContactKeys.push('PDL')
  }
}

const receipts: unknown[] = []
const results: CaseResult[] = []
let crashed = false
for await (const r of runMatrixCases(cases, async c => {
  const tenantId = tenantOf(c)
  personal?.nextCase()
  const before = personal?.usage()
  if (chatgpt) process.env.DAZL_CHATGPT_TEST_USERS = tenantId
  let scanId: string | undefined
  let candidates: Parameters<NonNullable<RunDeps['onApolloEvidence']>>[0] | undefined
  let run: typeof runJob | undefined
  if (evidenceOutput) {
    const runner = await import('../lib/scan/runner.ts')
    run = (store, job, deps) => {
      scanId = job.id
      return runner.runJob(store, job, { ...deps, onApolloEvidence: rows => { candidates = rows } })
    }
  }
  const r = await runCase(db, c, { tenant: tenantId, cap, timeoutS, thresholds, deps: { master }, contacts, run })
  // runCase races its watchdog against the worker. A stopped SQL job prevents
  // later reservations, but an already-running Codex process also needs cancellation.
  if (personal && (r.error || r.status !== 'done' || r.cost_unsettled || r.cost_over_cap)) personal.cancel()
  // Ledger rows track the app's reservations. CLI search turns can serve
  // multiple queries and do not necessarily have a corresponding ledger row.
  const after = personal?.usage()
  const cli = before && after ? { search_turns: after.search_turns - before.search_turns, model_turns: after.model_turns - before.model_turns } : undefined
  receipts.push({ id: c.id, cli, ...(personal?.reason() ? { cli_error: cliCode(personal.reason()!) } : {}), calls: db.prepare(
    'SELECT status, COUNT(*) AS calls, SUM(actual_usd) AS actual_usd FROM scan_spend_calls WHERE user_id = ? GROUP BY status ORDER BY status'
  ).all(tenantId) })
  if (evidenceOutput) {
    if (scanId && candidates && !r.error && !r.cost_over_cap && r.status === 'done') {
      const snapshot = { complete: true, tenantId, scanId, scanLimit: apolloBudget, candidates }
      writeFileSync(expand(evidenceOutput), JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 })
      console.error(`Apollo evidence saved: ${candidates.length} eligible lead(s); no Apollo requests sent`)
    } else {
      crashed = true
      console.error('Apollo evidence collection incomplete. No snapshot written.')
    }
  }
  if (personal?.stopped() || (personal && r.error)) {
    crashed = true
    const cause = personal?.reason()
    const error = cause && cause !== 'codex_cancelled' && !r.cost_unsettled ? cause : r.error ?? (r.cost_over_cap ? 'cost_over_cap' : 'codex_stopped')
    return { ...r, pass: false, status: 'INCOMPLETE', error: cliCode(error) } as CaseResult
  }
  if (unexpectedModel) return { ...r, pass: false, status: 'INCOMPLETE', error: 'unexpected_model', usd: null, cost_unsettled: true } as CaseResult
  return r
})) {
  results.push(r)
  console.error(`${r.id}: ${r.status}${r.error ? ` (${r.error})` : ''} cand=${r.candidates} leads=${r.leads} ready=${r.ready} usd=${r.usd == null ? '?' : r.usd.toFixed(3)} (${r.seconds}s)`)
  if (crashed || (personal && !r.pass && r.status !== 'done')) break
}

const costUnsettled = results.some(r => r.cost_unsettled)
const costOverCap = results.some(r => r.cost_over_cap)
const budgetStopped = results.some(r => r.error === 'budget_stopped')
const stopped = costUnsettled ? 'cost_unsettled' : costOverCap ? 'cost_over_cap' : budgetStopped ? 'budget_stopped' : null
const stopNote = stopped ? `Benchmark stopped after ${results.length}/${cases.length} cases: ${costUnsettled
  ? 'reconcile unsettled spend before running more.' : costOverCap ? 'settled spend exceeded the case cap.' : 'the scan stopped at its spending limit.'}\n\n` : ''
const modeLine = claude ? `mode: claude-cli · ${claude.model} (${claude.effort} effort) · Claude Code ${claude.version} · compare only with the same mode, model and CLI version` : ''
const table = stopNote + matrixTable(results, thresholds, { commit, date, contacts: contacts ? savedContactKeys : null })
const outDir = path.resolve(expand(opt('out') ?? process.env.MATRIX_OUT ?? path.join(root, '..', 'matrix-local-results')))
mkdirSync(outDir, { recursive: true })
const stamp = `${new Date().toISOString().slice(0, 10)}-${commit}-${Date.now().toString(36)}`
writeFileSync(path.join(outDir, `${stamp}.txt`), (modeLine ? modeLine + '\n' : '') + table + '\n')
if (flag('json') || stopped || localCli) writeFileSync(path.join(outDir, `${stamp}.json`), JSON.stringify({ commit, date, engine, receipts, ...(planLimits ? { search_limits: planLimits, timeout_s: timeoutS } : {}), ...(localCodex ? { codex_model: flag('luna') ? 'gpt-6-luna' : 'cli-default' } : {}), ...(claude ? { claude_model: claude.model, claude_effort: claude.effort, claude_cli_version: claude.version, claude_usage: { ...claude.turn.report(), retried_turns: personal?.retried() } } : {}), mode: claude ? 'claude-cli' : localCodex ? 'codex-cli' : chatgpt ? 'chatgpt' : contacts ? 'contacts' : 'budget', cap_usd: cap, thresholds, planned_cases: cases.length, ...(stopped ? { stopped } : {}), results }, null, 2))
console.log(`engine: ${engine}`)
if (claude) console.log(modeLine)
console.log(table)
console.error(`written: ${path.join(outDir, `${stamp}.txt`)}`)
process.exit(crashed || stopped || (localCli && results.some(r => !r.pass)) ? 1 : 0)
