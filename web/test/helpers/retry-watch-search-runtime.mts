// Try again on a search saved without its offer, through the real POST /api/scan/retry and POST /api/scan
// (test/retry-watch-search-2124.test.ts). The watch run is made by the real scheduler (runDueWatches), which saves no offer
// unless one was confirmed for the watch's exact request: the shape of the #2124 search. Synthetic workspaces and offers,
// in-memory SQLite with every migration, network fenced; after() is captured, so the runner never starts and nothing is spent.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import Database from 'better-sqlite3'
import ts from 'typescript'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { setSellerLine } from './scan-route-auth-stub.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { saveKey } from '../../lib/llm/key-store.ts'
import { normalizeIcp } from '../../lib/scan/icp.ts'
import { normalizeScanBudget } from '../../lib/scan/run-budget.ts'
import { createWatch, runDueWatches } from '../../lib/watch.ts'
import { historyJobs } from '../../lib/scan/history-jobs.ts'
import { readPlayOffer } from '../../lib/scan/play-offer.ts'
import { readSellerLine } from '../../lib/auth-db.ts'
import { POST as RETRY } from '../../app/api/scan/retry/route.ts'

process.env.DAZL_MASTER_KEY = randomBytes(32).toString('base64')
globalThis.fetch = (async (u: unknown) => { throw new Error(`network fenced: ${String(u)}`) }) as typeof fetch

// The sentence the Try again button shows for a refusal: the real component's own mapping.
const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../../app/app/leads/retry-search.tsx', import.meta.url), 'utf8')
const compiled = ts.transpileModule(source, { fileName: 'retry-search.tsx', compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
const button = {} as { retryProblem: (status: number, result: unknown) => string }
const aliased: Record<string, unknown> = { '@/lib/scan/waiting-list-copy': await import('../../lib/scan/waiting-list-copy.ts') }
vm.runInNewContext(compiled, { exports: button, require: (name: string) => aliased[name] ?? require(name) })

const SELLS = 'Bookkeeping for small clinics'
const LINE = `${SELLS} - https://fixture.example`
const QUERY = 'Clinics in Fixtureville opening a second site in the past 90 days'
const ICP = normalizeIcp({ summary: 'Clinics in Fixtureville opening a second site', who: ['Practice Manager'], industries: ['Clinics'], sizes: [], where: ['Fixtureville'], signals: ['opening a second site'], exclude: ['franchise chains'] })!
const BUDGET = normalizeScanBudget({ max_usd: 0.5, credit_enrichment: false }, true)
assert.ok(BUDGET.ok)
const W = 'w'.repeat(32), N = 'n'.repeat(32), S = 's'.repeat(32)
const raw = new Database(':memory:'); migrateAllSqlite(raw); setScanDb(raw)
const db = sqliteDb(raw)
// S saved its website and nothing about what it sells.
for (const [t, sells, website] of [[W, SELLS, 'https://fixture.example'], [N, '', ''], [S, '', 'https://fixture.example']]) {
  raw.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt, sells, website) VALUES (?, ?, 'n', 'Fixture Co', 'x', 'y', ?, ?)").run(t, `${t.slice(0, 4)}@example.test`, sells, website)
  saveKey(raw, t, 'anthropic', 'sk-ant-api03-FIXTUREFIXTUREFIXTUREFIXTURE', Buffer.from(process.env.DAZL_MASTER_KEY!, 'base64'))
  // the line the real business profile store builds for this workspace
  setSellerLine(t, await readSellerLine(db, t))
}
assert.deepEqual([await readSellerLine(db, W), await readSellerLine(db, S)], [LINE, 'https://fixture.example'])
const now = Math.floor(Date.now() / 1000)
let ip = 0
const retry = async (tenant: string, job_id: string, key = `retry:${job_id}:${randomBytes(8).toString('hex')}`) => {
  setUser({ id: tenant, business_name: 'Fixture Co', email: `${tenant.slice(0, 4)}@example.test` })
  const r = await RETRY(new NextRequest('http://localhost/api/scan/retry', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', 'idempotency-key': key, 'x-forwarded-for': `10.2.0.${++ip}` }, body: JSON.stringify({ job_id }) }))
  return { status: r.status, body: await r.json() as Record<string, unknown> }
}
const fail = (id: string, error: string) => {
  raw.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(id)
  raw.prepare("UPDATE scan_jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(error, now, id)
}
const finish = (id: string) => { raw.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(id); raw.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(id) }
const jobCount = () => (raw.prepare('SELECT count(*) AS n FROM scan_jobs').get() as { n: number }).n
type JobRow = { query: string; icp: string | null; run_budget: string | null; offer: string | null; offer_set_at: number | null; seller: string | null; watch_id: string | null; status: string }
const job = (id: string) => raw.prepare('SELECT query, icp, run_budget, offer, offer_set_at, seller, watch_id, status FROM scan_jobs WHERE id = ?').get(id) as JobRow
// A watch run as the scheduler makes it: the watch's request, profile and limits, and no offer of its own.
async function watchRun(tenant: string, query = QUERY): Promise<string> {
  const { watch } = await createWatch(db, tenant, query, JSON.stringify(ICP), BUDGET.ok ? BUDGET.value : null, now - 8 * 86400)
  assert.ok(watch)
  assert.equal((await runDueWatches(db, { now: now - 3600 })).ran, 1)
  const { id } = raw.prepare('SELECT id FROM scan_jobs WHERE watch_id = ?').get(watch.id) as { id: string }
  const saved = job(id)
  assert.deepEqual([saved.offer, saved.seller, saved.query], [null, null, query], 'the scheduler saved this run without an offer')
  return id
}
// An older search, saved before searches kept an offer of their own.
function olderSearch(tenant: string, query: string | null, seller: string | null): string {
  const id = randomBytes(12).toString('hex')
  raw.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, seller, created_at) VALUES (?, ?, 'x', '(from request)', '-', ?, ?, ?)").run(id, tenant, query, seller, now - 40 * 86400)
  fail(id, 'source_error')
  return id
}

test('#2124 a failed watch run saved without an offer runs again with its own request and the workspace offer', async () => {
  const id = await watchRun(W)
  fail(id, 'accounting_uncertain')
  assert.equal((await historyJobs(db, W)).find(j => j.id === id)?.can_retry, true, 'Home offers Try again for it')
  const before = jobCount()
  const key = `retry:${id}:${randomBytes(8).toString('hex')}`
  const r = await retry(W, id, key)
  assert.equal(r.status, 202, JSON.stringify(r.body))
  assert.equal(jobCount(), before + 1)
  const again = job(r.body.job_id as string)
  assert.equal(again.status, 'pending')
  assert.equal(again.query, QUERY)
  assert.deepEqual(JSON.parse(again.icp!).exclude, ICP.exclude, 'the watch\'s own exclusions')
  assert.deepEqual(JSON.parse(again.run_budget!), { max_usd: 0.5, credit_enrichment: false }, 'the watch\'s own spending limits')
  assert.deepEqual([again.offer, again.offer_set_at, again.seller], [null, null, LINE], 'stored as a new search with this request is: the profile line, no offer marked as reviewed')
  assert.deepEqual(await readPlayOffer(db, W, r.body.job_id as string), { offer: SELLS, source: 'recorded', conflict: null }, 'it runs for the workspace offer')
  assert.equal(again.watch_id, null, 'a plain search: the watch keeps its own schedule')
  assert.equal((raw.prepare('SELECT sells FROM users WHERE id = ?').get(W) as { sells: string }).sells, SELLS)
  // the same click repeated after a lost answer finds that search instead of starting a second one
  assert.deepEqual(await retry(W, id, key), { status: 200, body: { job_id: r.body.job_id, status: 'pending', repeat: true } })
  assert.equal(jobCount(), before + 1)
  assert.deepEqual(await retry(N, id), { status: 404, body: { error: 'Search not found' } }, 'another workspace cannot run it')
  finish(r.body.job_id as string)
})

test('#2124 with nothing saved about what the workspace sells, Try again starts nothing and says to add it in Settings', async () => {
  const id = await watchRun(N)
  fail(id, 'accounting_uncertain')
  const before = jobCount()
  const r = await retry(N, id)
  assert.deepEqual(r, { status: 409, body: { error: 'offer_conflict', stated: null, saved: '', incomplete: true } })
  assert.equal(jobCount(), before, 'nothing queued')
  assert.equal(button.retryProblem(r.status, r.body), 'What you sell is missing or unclear in Settings, so this search can’t run again yet. Update it in Settings, then try again.')
  // a request that names its own offer is refused the same way: nothing in Settings to check it against
  const named = olderSearch(N, 'Selling CRM setup to clinics in Fixtureville', null), saved = jobCount()
  const n = await retry(N, named)
  assert.deepEqual(n, { status: 409, body: { error: 'offer_conflict', stated: 'CRM setup', saved: '', incomplete: true } })
  assert.equal(jobCount(), saved)
  assert.equal(button.retryProblem(n.status, n.body), 'What you sell is missing or unclear in Settings, so this search can’t run again yet. Update it in Settings, then try again.')
})

test('#2124 a workspace that saved only its website: Try again starts nothing and says to add what it sells', async () => {
  const SAYS = 'What you sell is missing or unclear in Settings, so this search can’t run again yet. Update it in Settings, then try again.'
  const id = await watchRun(S)
  fail(id, 'accounting_uncertain')
  const before = jobCount()
  const r = await retry(S, id)
  assert.deepEqual(r, { status: 409, body: { error: 'offer_conflict', stated: null, saved: '', incomplete: true } }, 'the website is not what it sells')
  assert.equal(jobCount(), before, 'nothing queued')
  assert.equal(button.retryProblem(r.status, r.body), SAYS)
  // an older search recorded beside that line is not retried for the website either
  const older = olderSearch(S, 'Clinics in Fixtureville hiring an office manager', 'https://fixture.example'), saved = jobCount()
  const o = await retry(S, older)
  assert.deepEqual(o, { status: 409, body: { error: 'offer_conflict', stated: null, saved: '', incomplete: true } })
  assert.equal(jobCount(), saved)
  assert.equal(button.retryProblem(o.status, o.body), SAYS)
})

test('#2124 an older search whose request names another offer than the saved one starts nothing and says why', async () => {
  const id = olderSearch(W, 'Selling CRM setup to clinics in Fixtureville', null)
  const before = jobCount()
  const r = await retry(W, id)
  assert.deepEqual(r, { status: 409, body: { error: 'offer_conflict', stated: 'CRM setup', saved: SELLS } })
  assert.equal(jobCount(), before)
  assert.equal(button.retryProblem(r.status, r.body), 'This search’s request doesn’t match what you sell in Settings. Update Settings or start a new search from Home.')
})

test('#2124 an older search saved with only a long profile line runs again with that line\'s offer, without its website', async () => {
  const offer = 'Bookkeeping and payroll for small clinics, dental offices and physiotherapy practices, with monthly reports'
  const id = olderSearch(W, 'Clinics in Fixtureville hiring an office manager', `${offer} - https://${'clinic-'.repeat(20)}books.example`)
  const r = await retry(W, id)
  assert.equal(r.status, 202, JSON.stringify(r.body))
  const again = job(r.body.job_id as string)
  assert.equal(again.offer, offer)
  assert.ok(again.offer_set_at, 'the offer this search ran with is kept for its request, as any offer a search is started with is')
  finish(r.body.job_id as string)
})

test('#2124 a watch run saved without an offer runs again with the offer the person confirmed for its request since', async () => {
  const query = 'Clinics in Fixtureville hiring a practice manager'
  const id = await watchRun(W, query)
  fail(id, 'source_error')
  const chosen = randomBytes(12).toString('hex')
  raw.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, seller, offer, offer_set_at, status, created_at) VALUES (?, ?, 'x', '(from request)', '-', ?, ?, 'Payroll for small clinics', ?, 'done', ?)").run(chosen, W, query, LINE, now - 60, now - 60)
  const r = await retry(W, id)
  assert.equal(r.status, 202, JSON.stringify(r.body))
  assert.equal(job(r.body.job_id as string).offer, 'Payroll for small clinics')
  finish(r.body.job_id as string)
})

test('#2124 a search saved without its request starts nothing and says so', async () => {
  const id = olderSearch(W, null, LINE)
  assert.equal((await historyJobs(db, W)).find(j => j.id === id)?.can_retry, false)
  const before = jobCount()
  const r = await retry(W, id)
  assert.deepEqual(r, { status: 409, body: { error: 'original_request_missing' } })
  assert.equal(jobCount(), before)
  assert.equal(button.retryProblem(r.status, r.body), 'This search was saved without its request, so it can’t run again. Start a new search from Home.')
})
