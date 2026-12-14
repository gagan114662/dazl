import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import { migrateScan, createQueryJob } from '../lib/scan/store.ts'
import { migratePlans } from '../lib/plans.ts'
import { migrateConnectors, saveCredential } from '../lib/connectors/store.ts'
import { migrateEvents } from '../lib/events/store.ts'
import type { Provider } from '../lib/llm/provider.ts'
import { resetTinyfishState, limits } from '../lib/search/tinyfish.ts'
import { PRICES_USD_PER_M, INPUT_MARGIN_TOKENS } from '../lib/llm/spend-guard.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { migrateWatch, createWatch, runDueWatches } from '../lib/watch.ts'
import { icpPrompt, MAX_QUERY } from '../lib/scan/icp.ts'
import { BUDGET_EXCLUDED_PATHS, DEFAULT_TINYFISH, PEOPLE_SEARCHES_MAX, describeRunBudget, profileGenerationWorstCaseUsd } from '../lib/scan/run-budget.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { isPlanPrompt, planReply, PLACE } from './helpers/request-plan-stub.ts'

// The remaining paths around the PARTIAL per-run budget (STATUS "Next"; #216/#217 follow-up). Stubs only, no network, no price.
// max_usd stays a reservation limit on guarded model requests; this file pins what ELSE bounds (or does not bound) each path.
const master = randomBytes(32); process.env.DAZL_MASTER_KEY = master.toString('base64')

test('the numbers the disclosure states are the numbers the code enforces', () => {
  const l = limits({})
  assert.deepEqual([DEFAULT_TINYFISH.searchesPerScan, DEFAULT_TINYFISH.fetchesPerScan, DEFAULT_TINYFISH.tenantDaily], [l.searchesPerScan, l.fetchesPerScan, l.tenantDaily])
  // docs/SPEC.md rule 3 (#2198): the ordinary people pass searches every company found; the account's daily count is what bounds it
  assert.equal(PEOPLE_SEARCHES_MAX, l.tenantDaily)
  const w = profileGenerationWorstCaseUsd()
  assert.ok(w > 0.001 && w < 0.05, `profile generation worst case is cents or less: ${w}`)
  const p = PRICES_USD_PER_M['claude-sonnet-4-5']; assert.ok(w > 800 * p.out / 1e6, 'includes the 800 output tokens')
  // the bound must dominate every allowed input shape: ASCII, quotes, backslashes, BMP and astral chars, control chars
  const bytesOf = (q: string, s: string) => new TextEncoder().encode(icpPrompt(q, s)).length
  const usd = (n: number) => ((n + INPUT_MARGIN_TOKENS) * p.in + 800 * p.out) / 1e6
  for (const c of ['x', '"', '\\', '\u20ac', '\u{1F600}', '\u0000', '\n']) assert.ok(usd(bytesOf(c.repeat(MAX_QUERY), c.repeat(300))) <= w, `bound covers ${JSON.stringify(c)}`)
})

test('the disclosure names every path and what bounds it, and still says it is not a whole-scan ceiling', () => {
  const all = BUDGET_EXCLUDED_PATHS.join('\n')
  for (const re of [/Profile generation[^\n]*about \$0\.\d+ worst case/, /TinyFish search and fetch[^\n]*COUNT, not dollars[^\n]*8 searches and 16 fetched pages/, /People search[^\n]*one TinyFish search per company found[^\n]*at most 200 units per account per day/, /Autopilot[^\n]*does NOT start autopilot/, /Weekly watches take their own budget/, /CSV imports take the narrowing flags only/, /NOT BOUNDED AT ALL: retries below dazl/, /Per-owner pools [^\n]*shared store: a restart, retry or second instance does not reset them/])
    assert.match(all, re)
  const d = describeRunBudget({ max_usd: 1 })
  assert.equal(d.scope, 'partial'); assert.match(d.ceiling, /not a whole-scan dollar ceiling/)
  assert.equal(d.surfaces.find(s => s.surface === 'autopilot')!.status, 'off')
})

// A successful stubbed scan, so the post-scan autopilot step is reached. Leads come from the free GDELT news path
// (an injected newsHttp turns it on): #379 refuses the unpriceable web-search research fallback on every run.
async function runScan(budget: string | null) {
  resetTinyfishState()
  const recent = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10)
  const QUOTE = 'Harbor Freight Supply of Columbus Ohio is hiring a payroll specialist to manage biweekly payroll'
  const lead = { company: 'Harbor Freight Supply', name: 'Pat Lee', contact: null, signal: 'Hiring a payroll specialist', score: 80, excerpt: QUOTE, source_url: 'https://jobs.example/hf', event_date: recent }
  const db = new Database(':memory:'); migrateScan(db); migrateKeys(db); migratePlans(db); migrateConnectors(db); migrateEvents(db)
  saveKey(db, 'A', 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  db.exec('CREATE TABLE users (id TEXT, business_name TEXT)'); db.prepare('INSERT INTO users VALUES (?, ?)').run('A', 'Acme') // the post-scan step reads the business name
  const id = createQueryJob(db, 'A', { query: 'Find Ohio companies hiring a payroll specialist', icp: JSON.stringify({ summary: 's', who: ['Controller'], industries: [], sizes: [], where: ['Ohio'], signals: ['payroll job'], exclude: [] }), runBudget: budget })
  const job = claimKeyedJob(db, id)!
  // The extraction call (the one paid model call of the primary path) answers with the candidate; every other model
  // call (query planning, verification, fit) answers 'supports' as before. research() must never be reached: #379.
  // #1395 SYNTHETIC request plan for 'Find Ohio companies hiring a payroll specialist': its one place as written ("Ohio").
  const OHIO_PLAN = planReply([PLACE.ohio], { signals: [{ kind: 'hiring', text: 'hiring a payroll specialist', negated: false }] })
  let researchCalls = 0
  const providers: Record<'anthropic' | 'openai', Provider> = { anthropic: { research: async () => { researchCalls++; return { text: '', citedUrls: [] } }, complete: async (_k, p, _f, max) => isPlanPrompt(p) ? OHIO_PLAN : max === 3000 ? JSON.stringify([lead]) : 'supports' }, openai: { research: async () => ({ text: '', citedUrls: [] }) } }
  saveCredential(db, 'A', 'enrich:apollo', 'apollo-test-key', master)
  let autopilot = 0; let apollo = 0
  const fetchImpl = (async (url: string | URL | Request) => {
    const u = String(url)
    if (u.includes('apollo')) apollo++
    if (u.includes('api.search.tinyfish.ai')) return new Response(JSON.stringify({ results: [{ url: lead.source_url, title: 'Harbor Freight Supply is hiring', snippet: QUOTE, date: recent }] }), { status: 200 })
    if (u.includes('api.fetch.tinyfish.ai')) return new Response(JSON.stringify({ results: [{ url: lead.source_url, title: 'Jobs', text: `Posted ${recent}. ${QUOTE}. Apply now.` }] }), { status: 200 })
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  const pageText = `Posted ${recent}. ${QUOTE}. Apply now. The payroll specialist owns biweekly payroll, benefits records and year-end filings for the Columbus team, working with the office manager on staffing plans.`
  const newsHttp = (async () => ({ status: 200, body: JSON.stringify({ articles: [{ url: lead.source_url, title: 'Harbor Freight Supply is hiring', seendate: recent.replaceAll('-', '') + 'T100000Z' }] }) })) as never
  const r = await runJob(db, job, { providers, master, fetchImpl, newsHttp, fetchPage: async () => ({ text: pageText, title: 'Jobs', retrievedAt: 1 }), score: false, ground: false, autopilot: (async () => { autopilot++; return { sent: 0, held: 0, skipped: 0 } }) as never })
  return { r, autopilot, apollo, researchCalls, status: (db.prepare('SELECT status FROM scan_jobs').get() as { status: string }).status }
}
test('#379: an unguarded run never reaches the unpriceable web-search research fallback (fail closed)', async () => {
  // Pre-fix this run ended 'done' with leads from provider.research - an unbounded, unpriced, unrecorded call.
  // Post-fix the real provider's retired research method refuses before any network call: the run ends honestly as
  // unbounded_fallback_hold (the refusal is the unpriceable research call, not a budget) and no web-search request is ever made.
  resetTinyfishState()
  const db = new Database(':memory:'); migrateScan(db); migrateKeys(db); migratePlans(db); migrateConnectors(db); migrateEvents(db)
  saveKey(db, 'A', 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  db.exec('CREATE TABLE users (id TEXT, business_name TEXT)'); db.prepare('INSERT INTO users VALUES (?, ?)').run('A', 'Acme')
  const id = createQueryJob(db, 'A', { query: 'Find Ohio companies hiring a payroll specialist', icp: JSON.stringify({ summary: 's', who: ['Controller'], industries: [], sizes: [], where: ['Ohio'], signals: ['payroll job'], exclude: [] }) })
  const job = claimKeyedJob(db, id)!
  // The production wiring: no injected provider. The retired real research method must refuse before any network
  // call (#379) - a web-search request to a model vendor would show up in webSearchCalls.
  let webSearchCalls = 0
  const fetchImpl = (async (u: string | URL | Request, init?: RequestInit) => {
    if ((String(u).includes('api.anthropic.com') || String(u).includes('api.openai.com')) && String(init?.body ?? '').includes('web_search')) webSearchCalls++
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  const r = await runJob(db, job, { master, fetchImpl, fetchPage: async () => ({ text: 'x'.repeat(300), title: 'Jobs', retrievedAt: 1 }), score: false, ground: false })
  assert.equal(r, 'failed')
  const row = db.prepare('SELECT status, error FROM scan_jobs').get() as { status: string; error: string }
  assert.equal(row.status, 'failed'); assert.equal(row.error, 'unbounded_fallback_hold', 'an honest stop naming the unpriceable fallback, never "nothing found" and never a budget stop')
  assert.equal(webSearchCalls, 0, 'the unpriceable call was refused at the provider boundary')
})

test('autopilot: a job that carries a budget never starts it; an unbudgeted job still does (control)', async () => {
  const control = await runScan(null)
  assert.equal(control.status, 'done'); assert.equal(control.autopilot, 1, 'fixture precondition: the post-scan autopilot step is reached')
  for (const b of ['{"max_usd":5}', '{"judge":false}', '{"paid_fallback":false}', '{"credit_enrichment":false}']) {
    const x = await runScan(b)
    assert.equal(x.autopilot, 0, `no autopilot under ${b}`)
  }
})

test('weekly watches: the budget is saved on the watch and every weekly run job carries it; an unbudgeted watch is unchanged', async () => {
  const db = new Database(':memory:'); migrateScan(db); migrateKeys(db); migratePlans(db); migrateWatch(db)
  saveKey(db, 'A', 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  const icp = JSON.stringify({ summary: 's', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [] })
  const w1 = (await createWatch(sqliteDb(db), 'A', 'dental practices in Toronto hiring', icp, '{"max_usd":0.25,"judge":false}')).watch!
  const w2 = (await createWatch(sqliteDb(db), 'A', 'dental practices in Ohio hiring', icp)).watch!
  assert.equal(w1.run_budget, '{"max_usd":0.25,"judge":false}'); assert.equal(w2.run_budget, null)
  // due watches -> one job each; the budgeted watch's job carries the budget
  db.prepare('UPDATE watches SET next_run_at = 0').run()
  assert.equal((await runDueWatches(sqliteDb(db), { now: 10 })).ran, 1, 'one scan at a time per user: the first due watch runs')
  const j = db.prepare('SELECT watch_id, run_budget FROM scan_jobs').all() as { watch_id: string; run_budget: string | null }[]
  assert.equal(j.length, 1); assert.equal(j[0].run_budget, j[0].watch_id === w1.id ? '{"max_usd":0.25,"judge":false}' : null)
  // an older database without the column is migrated in place
  const old = new Database(':memory:'); old.exec('CREATE TABLE watches (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, query TEXT NOT NULL, icp TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, next_run_at INTEGER NOT NULL, last_run_at INTEGER, paused_reason TEXT, created_at INTEGER NOT NULL DEFAULT 0)')
  migrateWatch(old); migrateWatch(old)
  assert.ok((old.prepare('PRAGMA table_info(watches)').all() as { name: string }[]).some(c => c.name === 'run_budget'))
})

test('run-budget.ts is bundled into the browser: it must not use Node-only globals (a Buffer reference crashed the whole leads page in the rendered check)', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/scan/run-budget.ts', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '')
  assert.doesNotMatch(src, /\bBuffer\b|\bprocess\./)
})

// Instinct #221: the disclosure said BYOK enrichment is off under ANY budget; the runner only turned it off for max_usd or
// credit_enrichment=false. Pin the runner and the surfaces row to each other for every budget form.
test('BYOK enrichment: runner behaviour equals the disclosed status for every budget form', async () => {
  const control = await runScan(null)
  assert.ok(control.apollo > 0, 'fixture precondition: an unbudgeted run with an Apollo key calls Apollo')
  for (const [b, off] of [['{"max_usd":5}', true], ['{"credit_enrichment":false}', true], ['{"judge":false}', false], ['{"paid_fallback":false}', false]] as const) {
    const x = await runScan(b)
    // paid_fallback=false makes this fixture (its leads come from web-search research) stop as budget_stopped before the
    // post-scan enrichment step, so the runner can only be observed there when the run reaches it
    if (off || x.status === 'done') assert.equal(x.apollo === 0, off, `runner under ${b}`)
    const row = describeRunBudget(JSON.parse(b)).surfaces.find(s => s.surface === 'credit_enrichment')!
    assert.equal(row.status, off ? 'off' : 'allowed', `disclosure under ${b}`)
  }
  assert.match(BUDGET_EXCLUDED_PATHS.join('\n'), /enrichment is switched OFF only when the budget has max_usd or credit_enrichment=false/)
})
