// Postgres port, batch 1 (docs/PLATFORM.md "Postgres port"): the real handlers of every route this batch moved to the
// Db layer, run on SQLite and on Postgres from the same seed, two tenants. Every response and every row the writes
// leave behind must be identical on both engines. On Postgres the raw SQLite handle is a trap: getScanDb() throws and
// DB_PATH points at a file that cannot be opened, so a route that still reached for SQLite would fail here.
// Synthetic data only; any outbound fetch fails the run.
import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { getDb, setDb, sqliteDb, pgDb, type Db } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { runPgMigrations } from '../../lib/db/migrate-pg.ts'
import { PG_URL, freshSchema } from './pg-test.ts'
import * as Legacy from '../../lib/scan/store.ts'

process.env.DB_PATH = '/nonexistent-dazl-dir/app.db' // getAuthDb() cannot open: any raw access fails
process.env.DAZL_TRIAL_ANTHROPIC_KEY = 'sk-ant-test-fixture-not-a-key' // makes the trial path run; never sent anywhere
process.env.DAZL_HERMES_SEARCH = '0'

const jobs = await import('../../app/api/scan/jobs/route.ts')
const latest = await import('../../app/api/scan/latest/route.ts')
const cancel = await import('../../app/api/scan/cancel/route.ts')
const confirm = await import('../../app/api/leads/[lead]/confirm/route.ts')
const quarantine = await import('../../app/api/leads/[lead]/quarantine/route.ts')
const exportRoute = await import('../../app/api/leads/export/route.ts')
const campaign = await import('../../app/api/campaigns/[id]/route.ts')
const profile = await import('../../app/api/settings/profile/route.ts')
const usage = await import('../../app/api/usage/route.ts')

globalThis.fetch = (async (u: unknown) => { throw new Error(`Unexpected network call: ${String(u)}`) }) as typeof fetch

const A = 'a'.repeat(32), B = 'b'.repeat(32)
// This month (the usage route counts this month's scans); fixture rows share created_at seconds, so ties must resolve the same way.
const now0 = new Date()
const T = Math.floor(Date.UTC(now0.getUTCFullYear(), now0.getUTCMonth(), 1) / 1000) + 60
const STARTED = Math.floor(Date.now() / 1000) - 5
const PREVIEW_NOW = T + 120
// Ids per seed. 'scrambled': ids out of insertion order, so insertion order and id order disagree on every tie.
// 'aligned': ids ascend in insertion order, so they agree, and the two engines must answer identically.
type Ids = ReturnType<typeof makeIds>
function makeIds(aligned: boolean) {
  return {
    J: aligned ? { aPending: 'a1'.repeat(12), aDone: 'a2'.repeat(12), aEmpty: 'a3'.repeat(12), bDone: 'b1'.repeat(12) }
      : { aPending: 'a3'.repeat(12), aDone: 'a1'.repeat(12), aEmpty: 'a2'.repeat(12), bDone: 'b1'.repeat(12) },
    L: aligned ? { second: '01'.repeat(12), first: '02'.repeat(12), review: '03'.repeat(12), third: '04'.repeat(12), bLead: 'b9'.repeat(12) }
      : { second: 'f1'.repeat(12), first: '0e'.repeat(12), review: '5d'.repeat(12), third: '7c'.repeat(12), bLead: 'b9'.repeat(12) },
    E: aligned ? ['e1', 'e2'] : ['e2', 'e1'], // insertion order of the two equally ranked people
    M: aligned ? ['m1', 'm2'] : ['m2', 'm1'], // insertion order of the two same-second messages
  }
}
const req = (url: string, method = 'GET', body?: unknown) => new NextRequest(`https://app.dazl.test${url}`, {
  method, headers: { 'content-type': 'application/json', host: 'app.dazl.test', origin: 'https://app.dazl.test', 'x-forwarded-for': '203.0.113.7' },
  body: body === undefined ? undefined : JSON.stringify(body) })
const ctx = <T extends object>(p: T) => ({ params: Promise.resolve(p) })

async function seed(db: Db, { J, L, E, M }: Ids): Promise<void> {
  const run = (sql: string, p: (string | number | null)[] = []) => db.run(sql, p)
  await run("INSERT INTO users (id, email, password_hash, salt, business_name, sells, website, created_at) VALUES (?, 'a@example.test', 'h', 's', 'Acme Co', 'dental software', 'https://acme.example', ?)", [A, T])
  await run("INSERT INTO users (id, email, password_hash, salt, business_name, created_at) VALUES (?, 'b@example.test', 'h', 's', 'Beta', ?)", [B, T])
  // each account's personal workspace, as sign-in creates it (the trial's principal is its founder: lib/billing/trial-budget.ts)
  for (const id of [A, B]) await run("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'w', 'personal', ?, ?)", [id, id, T])
  await run("INSERT INTO tenant_plans (tenant_id, plan, subscription_status) VALUES (?, 'pro', 'past_due')", [A])
  await run("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at, created_at) VALUES (?, 'anthropic', 'x', '1234', ?, ?)", [A, T, T])
  const job = async (id: string, user: string, query: string, at: number, icp: string | null = null) => {
    await run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, icp, created_at) VALUES (?, ?, ?, 'dental', 'Toronto', ?, ?, ?)", [id, user, query.slice(0, 150), query, icp, at])
  }
  // Inserted out of id order, within one second: insertion order must decide ties on SQLite, as before the port.
  await job(J.aPending, A, 'Pending search', T + 50)
  await job(J.aDone, A, 'Dental clinics hiring', T + 50, JSON.stringify({ who: ['Practice manager'] }))
  await job(J.aEmpty, A, 'Nothing found', T + 50)
  await job(J.bDone, B, 'Beta search', T + 40)
  for (const id of [J.aDone, J.bDone]) await run("UPDATE scan_jobs SET status = 'running', attempts = 1, claimed_at = ? WHERE id = ?", [T + 51, id])
  const lead = async (id: string, jobId: string, company: string, extra: { review?: string; confidence?: number } = {}) => run(
    "INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, score, fit, review_reason, confidence, evidence_excerpt, created_at) VALUES (?, ?, 'Pat', ?, 'Hiring a practice manager', ?, 70, 4, ?, ?, 'We are hiring', ?)",
    [id, jobId, company, `https://${company.toLowerCase().replace(/\W/g, '')}.example/jobs`, extra.review ?? null, extra.confidence ?? null, T + 60])
  await lead(L.second, J.aDone, 'Second Dental')
  await lead(L.first, J.aDone, 'First Dental')
  await lead(L.review, J.aDone, 'Review Dental', { review: 'quote_not_found' })
  await lead(L.third, J.aDone, 'Third Dental')
  await lead(L.bLead, J.bDone, 'Beta Lead', { review: 'quote_not_found' })
  for (const id of [J.aDone, J.bDone]) await run("UPDATE scan_jobs SET status = 'done', finished_at = ?, candidates = 4, verified = 3, needs_review = 1, dropped = 0, claimed_at = NULL WHERE id = ?", [T + 70, id])
  await run("UPDATE scan_jobs SET status = 'running', attempts = 1 WHERE id = ?", [J.aEmpty])
  await run("UPDATE scan_jobs SET status = 'failed', error = 'no_candidates', candidates = 0, finished_at = ? WHERE id = ?", [T + 80, J.aEmpty])
  await run('INSERT INTO scan_run_report (job_id, attempt, report) VALUES (?, 1, ?)', [J.aEmpty, JSON.stringify({ extraction: { reason: 'none_returned', results: 8, requested: 5, fetched: 4, fetch_failed: 1, fetched_unused: 0, fetched_too_short: 0, offered: 6, page_texts_given: 4, snippet_only: 2, job_pages_fetched: 0 } })])
  // Two people for one lead, equal rank: the first stored must win on both engines. Both are stored as the crawl stores an own-site bio
  // (#1037: the lead's buyer is a person its confirmed site lists with the LinkedIn that page links), on the site the crawl recorded as the lead's own.
  await run("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at) VALUES ('e0', ?, ?, 'sitecrawl', 'domain', 'firstdental.example|evidence_own_domain', 'domain-basis-v1:evidence_own_domain', 'https://firstdental.example/jobs', '2026-10-01', ?)", [L.first, A, T])
  for (const [id, who, slug] of [[E[0], 'Dana Lee, Practice Manager', 'dana-lee'], [E[1], 'Eli Novak, Practice Manager', 'eli-novak']]) {
    await run("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at) VALUES (?, ?, ?, 'sitecrawl', 'person', ?, ?, ?, '2026-10-01', ?)", [id, L.first, A, who, `sitecrawl-profile-v1: https://www.linkedin.com/in/${slug}-example`, `https://firstdental.example/team/${slug}`, T])
  }
  await run("INSERT INTO lead_sources (lead_id, collector, attempt) VALUES (?, 'news:gdelt', 1)", [L.second])
  for (const [id, lead, at] of [[M[0], L.second, T + 90], [M[1], L.first, T + 90], ['m3', L.third, T + 95]] as const) {
    await run("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, created_at) VALUES (?, ?, ?, 'pat@dental.example', 'Hello', 'A body that is long enough to pass.', ?)", [id, A, lead, at])
  }
  await run("INSERT INTO trial_scans (tenant_id, job_id, ip_hash) VALUES (?, ?, 'h')", [B, J.bDone])
  // #349: B saved no profile offer, only a Memory positioning: a new play of B starts from that (profile GET new_play_offer)
  await run("INSERT INTO tenant_memory (tenant_id, positioning) VALUES (?, 'Payroll software for restaurants')", [B])
}

type Out = { name: string; status: number; body: unknown }
async function call(name: string, res: Response | Promise<Response>): Promise<Out> {
  const r = await res
  const text = await r.text()
  let body: unknown = text
  try { body = JSON.parse(text) } catch { /* CSV */ }
  return { name, status: r.status, body }
}

async function readUsage(name: string): Promise<Out> {
  // #2345: both stores must report the same preview second even when their requests straddle a clock tick.
  const clock = mock.method(Date, 'now', () => PREVIEW_NOW * 1000 + 500)
  try { return await call(name, usage.GET(req('/api/usage'))) }
  finally { clock.mock.restore() }
}

// Times the writes take from the clock are compared as "set or not"; everything else exactly.
const shape = (rows: Record<string, unknown>[]) => rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, /_at$/.test(k) && typeof v === 'number' && v >= STARTED ? 'now' : v])))

async function scenario(db: Db, { J, L }: Ids): Promise<{ out: Out[]; rows: unknown }> {
  const out: Out[] = []
  setUser({ id: A, business_name: 'Acme Co' })
  out.push(await call('jobs', jobs.GET()))
  out.push(await call('latest', latest.GET()))
  out.push(await call('campaign', campaign.GET(new Request('https://x'), ctx({ id: J.aDone }))))
  out.push(await call('campaign empty', campaign.GET(new Request('https://x'), ctx({ id: J.aEmpty }))))
  out.push(await call('export', exportRoute.GET(req(`/api/leads/export?job_id=${J.aDone}`))))
  out.push(await call('export all', exportRoute.GET(req('/api/leads/export'))))
  out.push(await call('profile', profile.GET()))
  out.push(await call('profile save', profile.POST(req('/api/settings/profile', 'POST', { sells: '  dental scheduling ', business_name: '  Acme   Dental Co ', buyer: null }))))
  // The whole canonical buyer on BOTH engines: research with a rejection, country/language/window/lookalike survive
  // save + fresh read (the #1002 carry-through storage proof on Postgres, not only sqlite).
  const WHOLE = { summary: 'ONLY independent New York City clinics with 2-5 locations', who: ['Clinic administrators'], industries: ['Healthcare clinics'], sizes: ['2-5 locations'], where: ['New York City'], signals: ['Opened a new location within past 30 days'], exclude: ['Chains'], country: 'US', language: 'en', window_days: 180, lookalike: { v: 1, p: 6, q: 6, f: [{ d: 'i', t: 'dental', n: 3, x: 2.5 }], h: { p: 0.8, b: 0.4, n: 6 }, k: { c: 'abcde12345', x: 'zzzzz', n: 'yyyyy' } }, research: { v: 1, site: 'clinicdesk.example', q: 'Who buys this?', ans: { q: 'Who buys this?', o: 'o1', t: 'Clinic administrators' }, offers: [{ i: 'o1', n: 'ClinicDesk' }], hyps: [{ i: 'h1', o: 'o1', k: 'persona', t: 'Clinic administrators', s: 'sourced', u: 'https://clinicdesk.example/', q: 'for clinic administrators', at: 1800000000 }, { i: 'h2', o: 'o1', k: 'persona', t: 'Real estate coaches', s: 'rejected', u: 'https://clinicdesk.example/', q: null, at: null }] } }
  out.push(await call('profile save whole buyer', profile.POST(req('/api/settings/profile', 'POST', { buyer: WHOLE }))))
  out.push(await call('profile whole buyer read', profile.GET()))
  out.push(await readUsage('usage A'))
  out.push(await call('confirm', confirm.POST(req(`/api/leads/${L.review}/confirm`, 'POST', {}), ctx({ lead: L.review }))))
  out.push(await call('confirm again', confirm.POST(req(`/api/leads/${L.review}/confirm`, 'POST', {}), ctx({ lead: L.review }))))
  out.push(await call('quarantine', quarantine.POST(req(`/api/leads/${L.third}/quarantine`, 'POST', { reason: 'wrong\ncompany' }), ctx({ lead: L.third }))))
  out.push(await call('export after quarantine', exportRoute.GET(req(`/api/leads/export?job_id=${J.aDone}`))))
  out.push(await call('cancel', cancel.POST(req('/api/scan/cancel', 'POST', { job_id: J.aPending }))))
  out.push(await call('cancel finished', cancel.POST(req('/api/scan/cancel', 'POST', { job_id: J.aDone }))))
  // Tenant B on tenant A's ids: refused, nothing of A's returned or changed.
  setUser({ id: B, business_name: 'Beta' })
  out.push(await call('B campaign of A', campaign.GET(new Request('https://x'), ctx({ id: J.aDone }))))
  out.push(await call('B export of A', exportRoute.GET(req(`/api/leads/export?job_id=${J.aDone}`))))
  out.push(await call('B unconfirm A', confirm.DELETE(req(`/api/leads/${L.review}/confirm`, 'DELETE'), ctx({ lead: L.review }))))
  out.push(await call('B release A', quarantine.DELETE(req(`/api/leads/${L.third}/quarantine`, 'DELETE'), ctx({ lead: L.third }))))
  out.push(await call('B cancel A', cancel.POST(req('/api/scan/cancel', 'POST', { job_id: J.aDone }))))
  out.push(await call('B jobs', jobs.GET()))
  out.push(await readUsage('B usage'))
  out.push(await call('B profile', profile.GET()))
  setUser({ id: A, business_name: 'Acme Co' })
  out.push(await call('unconfirm', confirm.DELETE(req(`/api/leads/${L.review}/confirm`, 'DELETE'), ctx({ lead: L.review }))))
  out.push(await call('release', quarantine.DELETE(req(`/api/leads/${L.third}/quarantine`, 'DELETE'), ctx({ lead: L.third }))))
  const rows = {
    users: await db.all('SELECT id, business_name, sells, website, buyer_profile FROM users ORDER BY id'),
    leads: shape(await db.all('SELECT id, review_reason, human_confirmed_at, human_confirmed_from, quarantined_at, quarantine_reason FROM leads ORDER BY id')),
    jobs: shape(await db.all('SELECT id, status, error, attempts, finished_at FROM scan_jobs ORDER BY id')),
  }
  return { out, rows }
}

async function onSqlite(ids: Ids) {
  const lite = new Database(':memory:')
  migrateAllSqlite(lite)
  setScanDb(lite)
  await seed(sqliteDb(lite), ids)
  return { lite, ...await scenario(sqliteDb(lite), ids) }
}

async function onPg(ids: Ids) {
  const s = await freshSchema()
  const pg = pgDb({ connectionString: PG_URL!, searchPath: s.schema, max: 3 })
  try {
    await runPgMigrations(pg.pool)
    setScanDb(null as unknown as Database.Database) // getScanDb() now throws 'test database unset'
    setDb(pg)
    assert.equal((await getDb()).kind, 'pg', 'engine canary: the route-facing store IS Postgres, not a fixture SQLite repointed by setScanDb')
    await seed(pg, ids)
    return await scenario(pg, ids)
  } finally { await pg.close(); await s.drop() }
}

const jobIds = (o: Out) => (o.body as { jobs: { id: string }[] }).jobs.map(j => j.id)
const csvCompanies = (o: Out) => String(o.body).split('\n').slice(1).filter(Boolean).map(l => l.split(',')[0])
const campaignLeads = (o: Out) => (o.body as { leads: { id: string }[] }).leads.map(l => l.id)
const campaignMessages = (o: Out) => (o.body as { messages: { id: string }[] }).messages.map(m => m.id)

test('batch 1 routes on SQLite answer exactly as the raw store did, including same-second ties', async () => {
  const ids = makeIds(false), { J, L } = ids
  const { lite, out } = await onSqlite(ids)
  const by = (n: string) => out.find(o => o.name === n)!
  assert.deepEqual(jobIds(by('jobs')), [J.aEmpty, J.aDone, J.aPending], 'same-second jobs newest-inserted first')
  assert.deepEqual(jobIds(by('jobs')), Legacy.listJobs(lite, A).map(j => j.id), 'as the raw store listed them')
  assert.equal((by('latest').body as { query: string }).query, Legacy.latestQueryJob(lite, A)!.query)
  assert.deepEqual(campaignLeads(by('campaign')), [L.second, L.first, L.review, L.third], 'campaign leads in insertion order')
  assert.deepEqual(campaignMessages(by('campaign')), ['m3', 'm1', 'm2'], 'newest first, same-second ties newest-inserted first')
  assert.match((by('campaign empty').body as { job: { empty_reason: string } }).job.empty_reason, /^The search returned 8 results/)
  assert.deepEqual(csvCompanies(by('export')), ['Second Dental', 'First Dental', 'Review Dental', 'Third Dental'], 'export rows in insertion order')
  assert.deepEqual(csvCompanies(by('export')), Legacy.exportLeads(lite, A, J.aDone).map(r => (r as { company: string }).company), 'as the raw store exported them')
  const csv = String(by('export').body).split('\n')
  assert.match(csv.find(l => l.startsWith('First Dental'))!, /Dana Lee/, 'the first stored person wins a ranking tie')
  assert.match(csv.find(l => l.startsWith('Second Dental'))!, /GDELT/)
  assert.ok(!String(by('export after quarantine').body).includes('Third Dental'))
  assert.deepEqual([by('confirm').status, by('confirm again').status, by('quarantine').status, by('cancel').status, by('cancel finished').status], [200, 404, 200, 200, 409])
  assert.deepEqual([by('B campaign of A').status, by('B unconfirm A').status, by('B release A').status, by('B cancel A').status], [404, 404, 404, 404])
  assert.ok(!String(by('B export of A').body).includes('Dental'))
  assert.deepEqual(jobIds(by('B jobs')), [J.bDone])
  // billing_available (GetFoolish/dazl-qa#2) is not stored: it is false here because no plan can be bought in this test environment (lib/beta.ts)
  // plan_interest (GetFoolish/dazl-qa#2, owner decision 2026-12-08): this account has not asked to be told when plans open; the box would name its own address
  assert.deepEqual(by('usage A').body, {
    plan: 'pro', scans_used: 2, finished_searches: 1, billing_available: false, can_manage_billing: true,
    plan_interest: false, plan_interest_email: `${A}@example.test`, scan_limit: null, has_key: true,
    billing_status: 'past_due', trial: null, scheduled_model: 'provider', scheduled_trial: null, preview_now: PREVIEW_NOW,
  })
  // 2 of 3 trial scans left; no trial budget configured here (lib/billing/trial-budget.ts), so none would run now
  assert.deepEqual((by('B usage').body as { trial: unknown }).trial, { funded: false, remaining: 2, cap: 3, blocked: 'not_configured', used: 1, exempt: false })
  // skip_kinds (18b09957): the seller's own "don't approach" list is part of the saved profile's answer; none was saved here
  assert.deepEqual(by('profile save').body, { ok: true, sells: 'dental scheduling', website: 'https://acme.example', business_name: 'Acme Dental Co', buyer: null, timezone: null, skip_kinds: '' })
  const wholeRead = (by('profile whole buyer read').body as { buyer: Record<string, unknown> }).buyer
  assert.equal(wholeRead.window_days, 180)
  assert.equal(wholeRead.country, 'US')
  assert.equal(wholeRead.language, 'en')
  assert.deepEqual((wholeRead.lookalike as { p: number }).p, 6)
  assert.deepEqual(((wholeRead.research as { hyps: { s: string }[] }).hyps.map(h => h.s)), ['sourced', 'rejected'], 'the rejection survives save + fresh read on both engines')
  assert.deepEqual(wholeRead, (by('profile save whole buyer').body as { buyer: unknown }).buyer, 'the save response is what a fresh read returns')
  // what a new play starts from (#349): the profile offer without its website, else the Memory positioning; per tenant
  assert.equal((by('profile').body as { new_play_offer: unknown }).new_play_offer, 'dental software')
  assert.equal((by('B profile').body as { new_play_offer: unknown }).new_play_offer, 'Payroll software for restaurants')
  assert.deepEqual([by('unconfirm').status, by('release').status], [200, 200])
})

// Both seeds: 'aligned' (ids ascend in insertion order) and 'scrambled' (ids disagree with insertion order on every
// tie). insert_seq (lib/db/insertion-order.ts) is the insertion order on both engines, so even the scrambled ties
// must come back identically.
for (const aligned of [true, false]) {
  test(`batch 1 routes (${aligned ? 'aligned' : 'scrambled'} ids): identical responses and writes on SQLite and Postgres; Postgres never touches the SQLite handle`, { skip: PG_URL ? false : 'DAZL_TEST_PG_URL not set' }, async () => {
    const ids = makeIds(aligned)
    const sqlite = await onSqlite(ids)
    const pg = await onPg(ids)
    for (const [i, o] of sqlite.out.entries()) assert.deepEqual(pg.out[i], o, `${o.name}: Postgres answered differently`)
    assert.deepEqual(pg.rows, sqlite.rows, 'rows after the writes differ')
    console.log(`BATCH1 ROUTES IDENTICAL ${aligned ? 'aligned' : 'scrambled'}`)
  })
}

test('Postgres keeps insertion order for same-second ties (insert_seq), not id order', { skip: PG_URL ? false : 'DAZL_TEST_PG_URL not set' }, async () => {
  const ids = makeIds(false), { J, L } = ids
  const pg = await onPg(ids)
  const by = (n: string) => pg.out.find(o => o.name === n)!
  assert.deepEqual(jobIds(by('jobs')), [J.aEmpty, J.aDone, J.aPending], 'newest-inserted first, as on SQLite')
  assert.deepEqual(campaignLeads(by('campaign')), [L.second, L.first, L.review, L.third])
  assert.deepEqual(campaignMessages(by('campaign')), ['m3', 'm1', 'm2'])
  assert.match(String(by('export').body).split('\n').find(l => l.startsWith('First Dental'))!, /Dana Lee/, 'the first stored person wins the ranking tie')
})
