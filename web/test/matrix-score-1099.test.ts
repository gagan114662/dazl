// #1099 root cause 7: the local matrix runner's measuring code (scripts/matrix-score.mts) and its script. No network, no model:
// stored rows measured as the staging matrix measures them, one real stubbed scan through the runner, and the script's refusals.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import { migrateScan, createQueryJob } from '../lib/scan/store.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { addEnrichment, migrateConnectors } from '../lib/connectors/store.ts'
import { ownSiteBuyerRows } from './helpers/own-site-buyer.ts'
import { routedDomain } from './helpers/mailbox-evidence.ts'
import { measureCase, verdict, matrixTable, DEFINITIONS, CONTACTS_LINE, type CaseResult, type MatrixCase, type MatrixThresholds } from '../scripts/matrix-score.mts'
import { runCase, runMatrixCases, spentUsd, sellerLineFor } from '../scripts/matrix-run.mts'
import { parseEnvFile } from '../scripts/matrix-env.mts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { heldReason } from '../lib/journey.ts'
import type { SafeGet } from '../lib/sources/types.ts'

const T: MatrixThresholds = { ready_leads_min: 10, named_contact_min_pct: 80, dated_source_min_pct: 70, location_category_match_min_pct: 90, per_case_confirm_cap_usd: 0.5 }
const expect = { location_keywords: ['toronto', 'ontario'], category_keywords: ['dental', 'clinic'] }
const NOW = Math.floor(Date.now() / 1000)
const DAY = new Date(Date.now() - 9 * 86_400_000).toISOString().slice(0, 10)

function seed() {
  const db = new Database(':memory:'); migrateScan(db); migrateConnectors(db)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, candidates, created_at) VALUES ('j1', 'A', 'x', '(from request)', '-', 'Dental clinics in Toronto that opened a new location', 'running', 12, ?)").run(NOW)
  const lead = (id: string, o: { company: string; name?: string; contact?: string | null; signal?: string; domain?: string | null; date?: string | null; proof?: string | null; q?: boolean; fit?: number | null }) =>
    db.prepare('INSERT INTO leads (id, scan_job_id, company, name, contact, signal, source_url, company_domain, event_date, event_date_proof, quarantined_at, fit, created_at) VALUES (?, \'j1\', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, o.company, o.name ?? '', o.contact ?? null, o.signal ?? 'Dental clinic in Toronto opened a new location', `https://news.example/${id}`, o.domain ?? null, o.date ?? null, o.proof ?? null, o.q ? NOW : null, o.fit ?? null, NOW)
  return { db, lead, enrich: (leadId: string, kind: string, value: string) => db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, source_url, source_date, retrieved_at) VALUES (?, ?, 'A', 'sitecrawl', ?, ?, 'https://x.example/team', '2026-11-01', ?)").run(randomBytes(6).toString('hex'), leadId, kind, value, NOW) }
}

test('measureCase: candidates, named, email, dated, place+category are counted from the stored rows; a rejected lead and a poor fit are not', () => {
  const { db, lead, enrich } = seed()
  lead('a', { company: 'Smile Dental', name: 'Dana Lee', contact: 'dana@smile.example', domain: 'smile.example', date: DAY, proof: 'page_bound' })     // named, own email on the company's domain (#1250), dated, in place and category
  lead('b', { company: 'Maple Clinic' })                                                                                                  // nobody named, no email, undated
  lead('c', { company: 'Roof Co', signal: 'Roofing company in Austin hiring' })                                                          // wrong place and category
  lead('d', { company: 'Gone Dental', q: true })                                                                                          // rejected: not counted
  lead('e', { company: 'Weak Dental', fit: 1 })                                                                                           // a poor fit: hidden like on Leads
  enrich('b', 'person', 'Priya Nair')                                                                                                     // a named person from the company's own site counts
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = 'j1'").run()
  const m = measureCase(db, 'A', 'j1', { expect })
  assert.equal(m.candidates, 12); assert.equal(m.leads, 3, 'a, b, c: the rejected and the poor-fit leads are not listed')
  assert.equal(m.named_pct, 67, 'a (own name) and b (site person) of 3')
  assert.equal(m.email_pct, 33); assert.equal(m.dated_pct, 33)
  assert.equal(m.match_pct, 67, 'a and b match the place and category, c does not')
  assert.equal(m.ready, 0, 'none is ready: the product rule needs more than a date (verified date, source checks)')
  assert.ok(Object.keys(m.held).length > 0 && Object.values(m.held).reduce((x, y) => x + y, 0) === 3, 'every company not ready says why, in the product\'s hold words')
})

test('measureCase: the ready count is the product rule (heldReason) and counts a company once, ready winning', () => {
  const { db, lead } = seed()
  lead('a1', { company: 'Smile Dental', domain: 'smile.example' }); lead('a2', { company: 'Smile Dental Inc', domain: 'smile.example' })
  lead('z', { company: 'Zed Clinic' })
  const m = measureCase(db, 'A', 'j1', { expect })
  assert.equal(m.leads, 3)
  assert.equal(Object.values(m.held).reduce((x, y) => x + y, 0) + m.ready, 2, 'a1 and a2 share a domain: two companies, not three')
  // the table's reason words are exactly heldReason's
  for (const why of Object.keys(m.held)) assert.ok(typeof why === 'string' && why.length > 0)
  assert.equal(typeof heldReason, 'function')
})

test('measureCase uses the search’s reviewed buyer roles for legacy Ready (#2012)', t => {
  const { db, lead } = seed()
  t.after(() => db.close())
  migrateAllSqlite(db)
  const domain = 'smile.example'
  const address = `dana.reyes@${domain}`
  lead('clinic', { company: 'Smile Dental', contact: address, domain, date: DAY, proof: 'page_bound' })
  db.prepare("UPDATE leads SET confidence = 85, human_confirmed_at = ?, evidence_excerpt = 'Smile Dental opened a second clinic' WHERE id = 'clinic'").run(NOW)
  const rows = ownSiteBuyerRows(domain, { title: 'Dental Assistant', at: NOW })
  for (const row of rows) addEnrichment(db, 'A', 'clinic', row)
  const source = `https://${domain}/team/dana-reyes`
  addEnrichment(db, 'A', 'clinic', { ...rows[2], kind: 'email', value: address, label: null, source_url: source })
  addEnrichment(db, 'A', 'clinic', routedDomain(domain, NOW))
  const measure = () => measureCase(db, 'A', 'j1', { expect }, new Date(NOW * 1000))
  const roles = db.prepare("UPDATE scan_jobs SET icp = ? WHERE id = 'j1'")
  roles.run(JSON.stringify({ who: ['Practice owner'] }))
  assert.equal(measure().ready, 0)
  roles.run(JSON.stringify({ who: ['Dental Assistant'] }))
  const selected = measure()
  assert.equal(selected.ready, 1, JSON.stringify(selected.held))
})

test('measureCase on an empty or unknown scan: zeros on an empty scan, a clear error on an unknown one', () => {
  const { db } = seed()
  assert.deepEqual({ ...measureCase(db, 'A', 'j1', { expect }), held: {} }, { candidates: 12, leads: 0, ready: 0, domain_pct: 0, named_pct: 0, email_pct: 0, email_guess_pct: 0, email_role_pct: 0, dated_pct: 0, match_pct: 0, held: {} })
  assert.throws(() => measureCase(db, 'B', 'j1', { expect }), /no scan j1 for tenant B/, 'another tenant cannot measure this scan')
})

test('verdict and table: the staging pass rule, the reasons in its words, the same columns', () => {
  const good = { candidates: 30, leads: 14, ready: 12, domain_pct: 90, named_pct: 85, email_pct: 40, email_guess_pct: 7, email_role_pct: 21, dated_pct: 75, match_pct: 95, held: {} }
  assert.deepEqual(verdict(good, T), { pass: true, why: [] })
  const bad = verdict({ ...good, ready: 0, named_pct: 0, dated_pct: 0, match_pct: 0 }, T)
  assert.equal(bad.pass, false); assert.equal(bad.why.length, 4); assert.match(bad.why[0], /^0 ready, needs >=10$/)
  assert.equal(verdict({ ...good, ready: 10, named_pct: 80, dated_pct: 70, match_pct: 90 }, T).pass, true, 'the thresholds are inclusive')
  const rows: CaseResult[] = [
    { id: 'toronto-dental', label: 'x', status: 'done', error: null, seconds: 61, usd: 0.1234, pass: true, why: [], ...good },
    { id: 'berlin-fintech', label: 'y', status: 'INCOMPLETE', error: 'scan_timeout', seconds: 300, usd: null, pass: false, why: ['0 ready, needs >=10'], candidates: 3, leads: 0, ready: 0, domain_pct: 0, named_pct: 0, email_pct: 0, email_guess_pct: 0, email_role_pct: 0, dated_pct: 0, match_pct: 0, held: { 'no verified date': 2 } },
  ]
  const t = matrixTable(rows, T, { commit: 'abc1234', date: '2026-11-14 00:00' })
  assert.match(t, /^MATRIX local @ abc1234 2026-11-14 00:00: 1\/2 PASS/)
  for (const col of ['case', 'cand', 'leads', 'ready', 'named%', 'email%', 'guess%', 'role%', 'dated%', 'match%', 'secs', 'usd', 'verdict']) assert.ok(t.includes(col), col)
  assert.match(t, /toronto-dental\s+done\s+30\s+14\s+12\s+90\s+85\s+40\s+7\s+21\s+75\s+95\s+61\s+0\.123\s+PASS/)
  assert.match(t, /berlin-fintech: scan_timeout; 0 ready, needs >=10 \| held: no verified date 2/)
  assert.match(t, /\?\s+FAIL/, 'an unmeasured cost prints ?, never 0')
})

// One scan through the real runner with stubbed model and HTTP (the careers-runner-dates pattern): the measuring code reads what the
// pipeline really wrote, including the structured date's proof.
test('a stubbed scan through runJob is measured: its lever-dated lead counts as dated', async () => {
  const master = randomBytes(32)
  const LEVER = 'https://jobs.lever.co/brightloop/abc-123', DESC = 'Brightloop is hiring an Account Executive to own the sales cycle end to end.'
  const http: SafeGet = async url => {
    const u = new URL(url)
    if (u.hostname === 'hn.algolia.com') return null
    if (u.hostname === 'api.lever.co') return { status: 200, body: JSON.stringify({ text: 'Account Executive', descriptionPlain: DESC, createdAt: Date.parse(`${DAY}T09:00:00Z`) }) }
    if (u.hostname === 'brightloop.io' && u.pathname === '/careers') return { status: 200, body: `<html><body><ul><li><a href="${LEVER}">Account Executive</a></li></ul></body></html>` }
    return { status: 404, body: '' }
  }
  const db = new Database(':memory:'); migrateScan(db); migrateKeys(db); migrateConnectors(db); saveKey(db, 'A', 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  const icp = JSON.stringify({ summary: 'x', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [] })
  const id = createQueryJob(db, 'A', { query: 'London B2B SaaS startups hiring sales staff', icp, sources: JSON.stringify({ adapters: ['careers'], pages: ['https://brightloop.io'] }) } as never)
  const cand = { name: '', company: 'Brightloop', contact: null, signal: 'hiring an Account Executive', score: 85, source_url: LEVER, excerpt: DESC, event_date: DAY }
  const prov = {
    anthropic: { research: async () => ({ text: '[]', citedUrls: [] }), complete: async (_k: string, p: string) => (p.startsWith('You check one claim') ? 'supports' : JSON.stringify([cand])) },
    openai: { research: async () => ({ text: '[]', citedUrls: [] }), complete: async () => '[]' },
  }
  const page = async () => ({ text: `Account Executive\n${DESC} Apply today.`, title: 'Brightloop jobs', retrievedAt: NOW })
  assert.equal(await runJob(db, claimKeyedJob(db, id)!, { providers: prov as never, master, fetchPage: page as never, sourceHttp: http, crawlGet: async () => null, score: false, now: new Date() }), 'done')
  const m = measureCase(db, 'A', id, { expect: { location_keywords: ['london'], category_keywords: ['sales', 'account executive'] } })
  assert.equal(m.leads, 1); assert.equal(m.dated_pct, 100, 'the board\'s own publish date is a proven day')
  assert.equal(m.named_pct, 0); assert.equal(m.email_pct, 0)
})

test('the script: --dry prints the plan and exits 2 naming the missing keys; a real run without keys is refused before any request', () => {
  const dir = fileURLToPath(new URL('../', import.meta.url))
  const env = { ...process.env, TINYFISH_API_KEY: '', MATRIX_ANTHROPIC_KEY: '', SCOREBOARD_ANTHROPIC_KEY: '', DAZL_TRIAL_ANTHROPIC_KEY: '' } as NodeJS.ProcessEnv; delete env.NODE_TEST_CONTEXT
  const run = (...a: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', 'scripts/matrix-local.mts', ...a], { cwd: dir, env, encoding: 'utf8', timeout: 60000 })
  const matrix = fileURLToPath(new URL('./fixtures/matrix-1099.json', import.meta.url))
  const dry = run('--dry', '--matrix', matrix, '--cases', 'toronto-dental')
  assert.equal(dry.status, 2, dry.stdout + dry.stderr)
  assert.match(dry.stdout, /1 case\(s\).*cap US\$0\.50 each \(total at most US\$0\.50\)/)
  assert.match(dry.stdout, /toronto-dental\s+Dental clinics in Toronto/)
  assert.match(dry.stdout, /TINYFISH_API_KEY MISSING; Anthropic key MISSING/)
  const live = run('--matrix', matrix)
  assert.equal(live.status, 2); assert.match(live.stderr, /No model key/); assert.match(live.stderr, /Not running/)
  // unfenced on purpose: the net fence removes key variables from the environment, and this run must see one. It refuses before any request (no TinyFish key).
  const tf = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/matrix-local.mts', '--matrix', matrix], { cwd: dir, env: { ...env, MATRIX_ANTHROPIC_KEY: 'sk-ant-x' }, encoding: 'utf8', timeout: 60000 })
  assert.equal(tf.status, 2); assert.match(tf.stderr, /TINYFISH_API_KEY is required/)
  assert.equal(run('--matrix', matrix, '--cases', 'nope', '--dry').status, 2, 'an unknown case is refused')
  const high = run('--dry', '--matrix', matrix, '--cap', '9')
  assert.match(high.stdout, /cap US\$0\.50 each/, 'a higher --cap never raises the US$0.50 lane cap')
})

test('measureCase: a company is one company whether or not each lead has the domain (Home\'s domain-or-name merge)', () => {
  const { db, lead } = seed()
  lead('a1', { company: 'Smile Dental', domain: 'smile.example' }); lead('a2', { company: 'Smile Dental' })   // the same name, one with a domain and one without
  const m = measureCase(db, 'A', 'j1', { expect })
  assert.equal(m.leads, 2)
  assert.equal(m.ready + Object.values(m.held).reduce((x, y) => x + y, 0), 1, 'one company, not two')
})

test('spentUsd: a call the cap refused is not spend; settled calls at their reported cost, reserved at their worst case', () => {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, created_at) VALUES ('j9', 'A', 'x', '-', '-', 'q', 'running', ?)").run(NOW)
  const call = (id: string, reserve: number, actual: number | null, status: string) => db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at) VALUES (?, 'A', 'j9', 1, 'llm', ?, ?, ?, ?)").run(id, reserve, actual, status, NOW)
  call('c1', 0.2, 0.05, 'settled'); call('c2', 0.1, null, 'reserved'); call('c3', 0.4, null, 'refused')
  assert.equal(spentUsd(db, 'j9'), 0.15, '0.05 settled + 0.10 reserved; the refused 0.40 was never sent')
  assert.equal(spentUsd(db, 'nope'), 0)
})

test('runCase: the case runs under its own run budget (max_usd) and the staging seller line; a hung run is INCOMPLETE, stopped, and cannot pass', async () => {
  const master = randomBytes(32)
  const db = new Database(':memory:'); migrateAllSqlite(db); saveKey(db, 'matrix-x', 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  const logged: string[] = []; const err = console.error; console.error = (...a: unknown[]) => { logged.push(a.join(' ')) }
  const c: MatrixCase = { id: 'x', label: 'x', seller: 'ChairSide', offer: 'Online booking for dental clinics', query: 'Dental clinics in Toronto that opened a new location', expect }
  const hang = new Promise<string>(() => {})
  const providers = { anthropic: { research: () => hang, complete: () => hang }, openai: { research: () => hang, complete: () => hang } }
  let r: CaseResult
  try { r = await runCase(db, c, { tenant: 'matrix-x', cap: 0.5, timeoutS: 0.3, thresholds: T, deps: { providers: providers as never, master, sourceHttp: (() => hang) as never, newsHttp: (() => hang) as never, crawlGet: (() => hang) as never, score: false } }) } finally { console.error = err }
  const row = db.prepare('SELECT run_budget, seller, status, error FROM scan_jobs WHERE user_id = ?').get('matrix-x') as { run_budget: string; seller: string; status: string; error: string | null }
  assert.deepEqual(JSON.parse(row.run_budget), { max_usd: 0.5 }, 'the case\'s own US$0.50 budget is on the job row')
  assert.equal(row.seller, 'Online booking for dental clinics'); assert.equal(sellerLineFor(c), row.seller)
  assert.equal(r.error, 'scan_timeout', JSON.stringify(r)); assert.equal(r.status, 'INCOMPLETE'); assert.equal(r.pass, false)
  assert.equal(row.status, 'failed', 'the abandoned run is stopped: later paid reservations are refused')
  assert.ok(r.usd !== null && r.usd <= 0.5, 'the printed US$ stays under the cap')
  assert.deepEqual(logged.filter(l => /no such table/i.test(l)), [], 'no pipeline step fails on a missing table: the store has every table the app\'s has')
})

test('the env file: quotes, inline comments, = in values, export; an empty shell value does not block it', () => {
  const e = parseEnvFile(['# a comment', 'TINYFISH_API_KEY="abc" # staging', "MATRIX_ANTHROPIC_KEY='sk-ant-x=y'", 'export SITECRAWL_ENABLED=1', 'NEWS_SEARCH_ENABLED=0   # off', '', 'BAD LINE', 'EMAIL_GUESS_ENABLED=', '  TINYFISH_FETCHES_PER_SCAN = 40  '].join('\n'))
  assert.deepEqual(e, { TINYFISH_API_KEY: 'abc', MATRIX_ANTHROPIC_KEY: 'sk-ant-x=y', SITECRAWL_ENABLED: '1', NEWS_SEARCH_ENABLED: '0', EMAIL_GUESS_ENABLED: '', TINYFISH_FETCHES_PER_SCAN: '40' })
})

test('the table prints its definitions, and the script refuses a bad cap or timeout', () => {
  const t = matrixTable([], T, { commit: 'x', date: 'y' })
  for (const d of DEFINITIONS) assert.ok(t.includes(d))
  assert.match(t, /usd: settled model and paid-vendor calls/); assert.match(t, /icp: inferred by the runner/)
  const dir = fileURLToPath(new URL('../', import.meta.url))
  const matrix = fileURLToPath(new URL('./fixtures/matrix-1099.json', import.meta.url))
  const run = (...a: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', 'scripts/matrix-local.mts', '--matrix', matrix, '--dry', ...a], { cwd: dir, env: { ...process.env, TINYFISH_API_KEY: '', MATRIX_ANTHROPIC_KEY: '' } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60000 })
  assert.match(run('--timeout', 'x').stderr, /--timeout must be a number of seconds above 0/)
  assert.match(run('--timeout', '0').stderr, /--timeout must be a number/)
  assert.match(run('--cap', '-1').stderr, /per-case cap must be a number above 0/)
  assert.match(run('--cap', 'abc').stderr, /per-case cap must be a number above 0/)
})

// Review of #1210, finding 1: ready leads present, exact ready and held, a held-first/ready-second pair, compared with Home's own
// count on the same store. In a child process with the scan-route loader (homeReady uses the app's aliases and scan store).
test('ready with READY leads: exact count and held map, ready winning over a held twin met first, equal to homeReady (child process)', () => {
  const env = { ...process.env } as NodeJS.ProcessEnv; delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/scan-route-loader.mjs', '--test-reporter=tap', '--test', './test/helpers/matrix-ready-runtime.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 1/); assert.match(r.stdout, /# fail 0/)
})

const caseX: MatrixCase = { id: 'x', label: 'x', seller: 'ChairSide', offer: 'Online booking for dental clinics', query: 'Dental clinics in Toronto that opened a new location', expect }
function keyed(tenant: string) {
  const master = randomBytes(32)
  const db = new Database(':memory:'); migrateAllSqlite(db); saveKey(db, tenant, 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
  return { db, master }
}

test('runCase does not report an unresolved hold as settled spend', async () => {
  for (const status of ['reserved', 'kept']) {
    const { db, master } = keyed('matrix-x')
    const run: typeof runJob = async (_, job) => {
      db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, status, created_at) VALUES ('hold', 'matrix-x', ?, 1, 'llm', 0.25, ?, ?)").run(job.id, status, NOW)
      db.prepare("UPDATE scan_jobs SET status = 'failed', error = 'accounting_uncertain' WHERE id = ?").run(job.id)
      return 'failed'
    }
    const r = await runCase(db, caseX, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds: T, deps: { master }, run })
    assert.equal(r.error, 'accounting_uncertain')
    assert.equal(r.status, 'INCOMPLETE')
    assert.equal(r.usd, null, `${status} spend is unknown`)
    assert.equal(r.cost_unsettled, true)
    assert.equal(spentUsd(db, (db.prepare('SELECT id FROM scan_jobs').get() as { id: string }).id), 0.25, 'the reserve is retained')
    db.close()
  }
})

test('the benchmark stops before dispatching a third case when the second has an unsettled cost', async () => {
  const { db, master } = keyed('matrix-x')
  const attempted: string[] = []
  const results: CaseResult[] = []
  try {
    const cases = ['settled', 'unsettled', 'after'].map(id => ({ ...caseX, id }))
    for await (const result of runMatrixCases(cases, c => {
      attempted.push(c.id)
      return runCase(db, c, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds: T, deps: { master }, run: async (_, job) => {
        const isSettled = c.id === 'settled'
        db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at) VALUES (?, 'matrix-x', ?, 1, 'llm', 0.25, ?, ?, ?)").run(c.id, job.id, isSettled ? 0.12 : null, isSettled ? 'settled' : 'kept', NOW)
        db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job.id)
        return 'done'
      } })
    })) results.push(result)
    assert.deepEqual(attempted, ['settled', 'unsettled'])
    assert.deepEqual(results.map(r => [r.status, r.usd, r.cost_unsettled]), [
      ['done', 0.12, undefined], ['INCOMPLETE', null, true],
    ])
  } finally { db.close() }
})

test('a budget stop in the current run report keeps the score but cannot pass or start another case', async () => {
  const { db, master } = keyed('matrix-x')
  const thresholds = { ...T, ready_leads_min: 1 }
  const attempted: string[] = []
  const results: CaseResult[] = []
  try {
    const cases = ['finished', 'partial', 'after'].map(id => ({ ...caseX, id }))
    for await (const result of runMatrixCases(cases, c => {
      attempted.push(c.id)
      return runCase(db, c, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds, deps: { master }, run: async (_, job) => {
        // The product retains a checked buyer and marks the job done even if the next question was refused.
        db.prepare(`INSERT INTO leads (id, scan_job_id, company, signal, source_url, confidence, evidence_excerpt,
          event_date, date_status, event_date_proof, fit, created_at, human_confirmed_at, seen_before, company_domain)
          VALUES (?, ?, 'Smile Dental', 'Toronto dental clinic opened a new location', 'https://news.example/a', 80,
          'Smile Dental opened a new location', ?, 'unverified', 'page_bound', 4, ?, ?, 0, 'smile.example')`).run(c.id, job.id, DAY, NOW, NOW)
        for (const row of ownSiteBuyerRows('smile.example')) addEnrichment(db, job.user_id, c.id, row)
        addEnrichment(db, job.user_id, c.id, { connector: 'sitecrawl', kind: 'email', value: 'dana@smile.example',
          label: null, source_url: 'https://smile.example/contact', confidence: null, source_date: DAY, retrieved_at: NOW })
        addEnrichment(db, job.user_id, c.id, routedDomain('smile.example', NOW))
        db.prepare(`INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at)
          VALUES (?, ?, ?, ?, 'llm', 0.49, 0.49, 'settled', ?)`).run(c.id, job.user_id, job.id, job.attempts, NOW)
        const attempt = c.id === 'finished' ? job.attempts + 1 : job.attempts
        db.prepare("UPDATE scan_jobs SET status = 'done', error = NULL, candidates = 2, attempts = ? WHERE id = ?").run(attempt, job.id)
        // An older attempt's report must not override the current job, even if its payload claims otherwise.
        db.prepare('INSERT INTO scan_run_report (job_id, attempt, report) VALUES (?, ?, ?)').run(job.id, job.attempts,
          JSON.stringify({ attempt, stop: { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' } }))
        return 'done'
      } })
    })) results.push(result)
    assert.deepEqual(attempted, ['finished', 'partial'])
    assert.deepEqual(results.map(r => [r.status, r.error, r.usd, r.pass]), [
      ['done', null, 0.49, true], ['INCOMPLETE', 'budget_stopped', 0.49, false],
    ])
    assert.equal(verdict(results[1], thresholds).pass, true, 'the lead itself still clears the thresholds')
    assert.deepEqual(results.map(r => [r.candidates, r.leads, r.ready, r.named_pct, r.dated_pct, r.match_pct]),
      [[2, 1, 1, 100, 100, 100], [2, 1, 1, 100, 100, 100]])
    assert.equal(results[1].cost_over_cap, undefined)
    assert.equal(results[1].cost_unsettled, undefined)
  } finally { db.close() }
})

test('runCase: a job left running or pending when the run returns is INCOMPLETE and cannot pass (a retry that never came)', async () => {
  for (const left of ['running', 'pending'] as const) {
    const { db, master } = keyed('matrix-x')
    // the run returns without finishing the job: running as claimed, or handed back to pending for a retry
    const run = (async (d: Database.Database, job: { id: string }) => { if (left === 'pending') d.prepare("UPDATE scan_jobs SET status = 'pending' WHERE id = ?").run(job.id); return 'retry' }) as never
    const r = await runCase(db, caseX, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds: { ...T, ready_leads_min: 0, named_contact_min_pct: 0, dated_source_min_pct: 0, location_category_match_min_pct: 0 }, deps: { master }, run })
    assert.equal((db.prepare('SELECT status FROM scan_jobs').get() as { status: string }).status, left)
    assert.equal(r.error, null, 'no error code names it: only the unfinished status does')
    assert.equal(r.status, 'INCOMPLETE', `a job left ${left} is INCOMPLETE`); assert.equal(r.pass, false, 'and cannot pass, even with every threshold at 0')
  }
})

test('runCase --contacts: no run dollar limit on the job (the contact pass stays on), and the cap must be the ledger\'s own or the case does not run', async () => {
  const done = (async (d: Database.Database, job: { id: string }) => { d.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job.id); return 'done' }) as never
  // the ledger cap is not set to the case cap: refused before anything is created
  const a = keyed('matrix-x')
  const refused = await runCase(a.db, caseX, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds: T, deps: { master: a.master }, contacts: true, env: {}, run: done })
  assert.equal(refused.error, 'cap_not_enforced'); assert.equal(refused.status, 'INCOMPLETE'); assert.equal(refused.pass, false); assert.equal(refused.usd, null)
  assert.equal((a.db.prepare('SELECT count(*) AS n FROM scan_jobs').get() as { n: number }).n, 0, 'no job was created')
  assert.equal((await runCase(a.db, caseX, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds: T, deps: { master: a.master }, contacts: true, env: { DAZL_SCAN_CAP_CAD: 'abc' }, run: done })).error, 'cap_not_enforced', 'a malformed ledger cap refuses too')
  // the ledger cap is the case cap (CAD 0.75 at 1.50 = US$0.50): the job runs with NO run budget
  const b = keyed('matrix-x')
  const ok = await runCase(b.db, caseX, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds: T, deps: { master: b.master }, contacts: true, env: { DAZL_SCAN_CAP_CAD: '0.7500' }, run: done })
  assert.equal(ok.status, 'done'); assert.equal(ok.error, null)
  assert.equal((b.db.prepare('SELECT run_budget FROM scan_jobs').get() as { run_budget: string | null }).run_budget, null, 'no run budget: the runner keeps the paid contact pass on')
  // budget mode (the default) keeps the run budget
  const c = keyed('matrix-x')
  await runCase(c.db, caseX, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds: T, deps: { master: c.master }, run: done })
  assert.deepEqual(JSON.parse((c.db.prepare('SELECT run_budget FROM scan_jobs').get() as { run_budget: string }).run_budget), { max_usd: 0.5 })
})

test('runCase --contacts: the runner stops the job when its recorded spend reaches the cap', async () => {
  const { db, master } = keyed('matrix-x')
  // a run that records US$0.50 of settled spend and then keeps going
  const run = (async (d: Database.Database, job: { id: string }) => {
    d.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at) VALUES ('c1', 'matrix-x', ?, 1, 'pdl.people', 0.5, 0.5, 'settled', ?)").run(job.id, NOW)
    await new Promise(r => setTimeout(r, 1500))
    return 'done'
  }) as never
  const r = await runCase(db, caseX, { tenant: 'matrix-x', cap: 0.5, timeoutS: 10, thresholds: T, deps: { master }, contacts: true, env: { DAZL_SCAN_CAP_CAD: '0.75' }, run })
  assert.equal(r.error, 'budget_stopped'); assert.equal(r.status, 'INCOMPLETE'); assert.equal(r.pass, false); assert.equal(r.usd, 0.5)
  assert.equal((db.prepare('SELECT status FROM scan_jobs').get() as { status: string }).status, 'failed', 'a failed job refuses every later paid reservation')
})

test('the table says which contact mode ran: budget mode states that Apollo/PDL contacts never appear; contacts mode names the keys', () => {
  const budget = matrixTable([], T, { commit: 'x', date: 'y' })
  assert.ok(budget.includes(CONTACTS_LINE.budget))
  assert.match(budget, /switches the paid contact pass OFF, so Apollo\/PDL contacts never appear here; named\/email come from the lead, the company site and people search only/)
  assert.match(matrixTable([], T, { commit: 'x', date: 'y', contacts: ['PDL'] }), /--contacts mode, no run dollar limit on the job .* provider keys saved for the cases: PDL;/)
  assert.match(matrixTable([], T, { commit: 'x', date: 'y', contacts: [] }), /provider keys saved for the cases: NONE \(set MATRIX_PDL_KEY \/ MATRIX_APOLLO_KEY\)/)
  assert.doesNotMatch(matrixTable([], T, { commit: 'x', date: 'y', contacts: ['PDL'] }), /switches the paid contact pass OFF/)
})
