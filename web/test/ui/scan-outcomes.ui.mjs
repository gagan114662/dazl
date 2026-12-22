// Rendered check for Past scans, Home unfinished runs and the campaign page.
// NOT part of `npm test`. Run:  cd web && npm run build && node test/ui/scan-outcomes.ui.mjs   (SHOTS=<dir> saves screenshots;
// BEFORE_ONLY=1 only takes the screenshots, for a build without this change).
// Real production build, throwaway database, server under test/helpers/net-fence.ts, and EVERY /api/* CALL ANSWERED
// FROM A STUB in the browser: no scan runs, nothing is drafted or sent. Off-host requests are aborted. It proves:
//   1. a failed scan, a none-extracted scan (never called "no matches"; the recorded diagnostic kept, so pages read but
//      nothing extracted differs from no search hits), an all-dropped scan, a budget stop, an older scan without
//      counts, interrupted enrichment and a rejected key keep distinct recorded outcomes; a technical failure offers
//      one plain retry, never a provider diagnostic or an invitation to change the budget;
//   2. the campaign page shows the same action and distinction, including an enriching scan;
//   3. Home shows unfinished runs only. Internal costs are never displayed as a customer bill.
//   4. loading writes nothing. A separate phone and desktop flow intercepts the exact retry, reject and undo requests.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pickUiPort } from '../helpers/ui-port.mjs'
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(dir, 'package.json'))
const notRun = reason => { console.log(`NOT RUN${process.env.SMOKE_ALLOW_SKIP === '1' ? ' (allowed by SMOKE_ALLOW_SKIP=1)' : ''}: ${reason}`); process.exit(process.env.SMOKE_ALLOW_SKIP === '1' ? 0 : 2) }
let chromium
try { ({ chromium } = require('playwright')) } catch (e) { notRun(e.message.split('\n')[0]) }
if (!existsSync(path.join(dir, '.next/BUILD_ID'))) notRun('no production build (run npm run build first)')
const Database = require('better-sqlite3'); const { createHash, randomBytes } = require('crypto')
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-scanoutcomes-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

// Fixture ids must satisfy the production isJobId check (/^[a-f0-9]{24}$/): derive each from its label as sha256 hex.
// A repeated letter silently breaks the campaign route for any label past 'f' (the 03:52 CI pixel failure).
const J = c => createHash('sha256').update('scan-outcomes:' + c).digest('hex').slice(0, 24)
const job = (id, query, o) => ({ id: J(id), query, has_retry_offer: true, business_name: '', csv_domain: null, created_at: 1761500000, finished_at: 1761500100, error: null, funded_by: 'user', candidates: null, verified: null, needs_review: null, dropped: null, enrich_started_at: null, enrich_finished_at: null, lead_count: 0, test_only: false, empty_reason: null, ...o })
// Diagnostics exactly as the server writes them (lib/scan/extraction-note.ts emptyExtractionReason).
const NO_HITS = 'The search returned 0 results; dazl asked to read 0 pages and read 0. The extraction step was given 0 items and returned 0 candidates. That is what is known: it does not show that no matching companies exist. Try rewording the request or widening the place or window.'
const READ_NONE = 'The search returned 8 results; dazl asked to read 5 pages and read 4 (1 page could not be read). The extraction step was given 6 items (4 page texts, 2 search snippets) and returned 0 candidates. That is what is known: it does not show that no matching companies exist. Try rewording the request or widening the place or window.'
const STALE = Math.floor(Date.now() / 1000) - 3600
const ALL = {
  leads: job('a', 'Dentists in Ohio opening a second location', { status: 'done', candidates: 9, verified: 4, needs_review: 1, dropped: 2, lead_count: 5 }),
  dropped: job('b', 'Roofers in Texas hiring estimators', { status: 'done', candidates: 6, verified: 0, needs_review: 0, dropped: 6 }),
  readNone: job('c', 'Breweries in Maine that just raised a round', { status: 'failed', error: 'no_candidates', candidates: 0, empty_reason: READ_NONE }),
  noHits: job('1', 'Lighthouse keepers in Kansas', { status: 'failed', error: 'no_candidates', candidates: 0, empty_reason: NO_HITS }),
  budget: job('d', 'Law firms in Denver moving offices', { status: 'failed', error: 'budget_stopped', stop_refusal_reason: 'over_limit' }),
  // A legacy budget_stopped row kept no reason: neutral words, never a budget-cause claim or budget-change advice.
  legacyBudget: job('j', 'Roofers in Boise', { status: 'failed', error: 'budget_stopped', stop_refusal_reason: null }),
  poolStop: job('k', 'Dentists in Akron', { status: 'failed', error: 'budget_stopped', stop_refusal_reason: 'owner_pool_limit' }),
  hardCap: job('m', 'Plumbers in Reno', { status: 'failed', error: 'budget_stopped', stop_refusal_reason: 'over_cap' }),
  failed: job('e', 'Gyms in Austin switching software', { status: 'failed', error: 'upstream 502' }),
  old: job('f', 'Cafes in Leeds', { status: 'done' }),
  ownKey: job('7', 'Florists in Bristol', { status: 'failed', error: 'key_rejected', funded_by: 'user' }),
  trialKey: job('8', 'Bakeries in Porto', { status: 'failed', error: 'key_rejected', funded_by: 'trial' }),
  unknownKey: job('9', 'Tailors in Lyon', { status: 'failed', error: 'key_rejected', funded_by: null }),
  enriching: job('2', 'Vets in Cork adding a clinic', { status: 'enriching', candidates: 5, verified: 2, needs_review: 0, dropped: 3, lead_count: 2 }),
  interrupted: job('3', 'Opticians in Bath hiring', { status: 'done', candidates: 5, verified: 2, needs_review: 0, dropped: 3, lead_count: 2, enrich_started_at: STALE }),
  // These causes remain distinct in records but are technical stops in the signed-in customer view.
  sourceErr: job('g', 'Plumbers in Reno expanding crews', { status: 'failed', error: 'source_error', failed_sources: ['News'] }),
  noDisc: job('h', 'Bookbinders in Ghent', { status: 'failed', error: 'no_discovery' }),
  holdErr: job('i', 'Chandlers in York', { status: 'failed', error: 'unbounded_fallback_hold' }),
}
// Fail fast, before the browser: every fixture id is a valid production job id and unique.
{
  const ids = Object.values(ALL).map(j => j.id)
  for (const id of ids) assert.match(id, /^[a-f0-9]{24}$/, `fixture id must pass the production isJobId check: ${id}`)
  assert.equal(new Set(ids).size, ids.length, 'fixture ids must be unique')
}

let JOBS = Object.values(ALL)
const writes = []
// #2326 records visible milestones. Validate the receipt separately so no
// unexpected tracking payload or customer action escapes the write checks.
function receipt(route, jobs) {
  const req = route.request()
  const data = req.postDataJSON()
  assert.ok(jobs.includes(data.job_id))
  assert.ok(['view', 'shown', 'ready', 'left'].includes(data.phase))
  assert.deepEqual(data, { event: 'search_view', job_id: data.job_id, phase: data.phase })
  return route.fulfill({ json: { ok: true } })
}
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1280, height: 1100 } })
await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
await ctx.route('**/*', async route => {
  const req = route.request(); const u = new URL(req.url()); const m = req.method()
  if (u.origin !== base) return route.abort()
  if (!u.pathname.startsWith('/api/')) return route.continue()
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  if (m === 'POST' && u.pathname === '/api/track') return receipt(route, Object.values(ALL).map(j => j.id))
  if (m !== 'GET') writes.push(`${m} ${u.pathname}`)
  if (u.pathname === '/api/scan/jobs') return json({ jobs: JOBS })
  if (u.pathname === '/api/monitors' && m === 'GET') return json({ monitors: [] })
  if (u.pathname === '/api/leads' && m === 'GET') return json({ job_id: u.searchParams.get('job_id'), status: 'failed', leads: [] })
  if (u.pathname === '/api/settings/profile') return json({ sells: 'Business software', website: '' })
  if (u.pathname === '/api/home/results') return json({ since: 1761000000, window_days: 30, tiles: { leads: 0, contacted: 0, replied: 0, interested: 0 }, latest_leads: [], latest_replies: [] })
  if (u.pathname === '/api/home/ready') return json({ ready: 0, scans: [] })
  // Single-scan status read (deep link): the failed source-error scan also carries the QA-shaped cost state - one
  // model call recorded with reported tokens but no settleable USD, plus a spend-cap reservation. The summary string
  // is exactly what compareActual (lib/scan/price-estimate.ts) produces for that input: unknown cost is named
  // unknown (never $0/free) and the reservation is named a reservation (never an invoice or a settled charge).
  if (u.pathname === '/api/scan/status') {
    const id = u.searchParams.get('job_id')
    // The QA truth (job 70a6111e): the served id claude-sonnet-4-5-20250929 is a KNOWN dated model - priceOf strips the
    // date, so 368in/74out prices to $0.002214, never "no listed price". The cap reservation is named as itself.
    if (id === ALL.sourceErr.id) return json({ status: 'failed', error: 'source_error', provider_issues: [], cost: { estimate: { total: { min: 0.001, max: 0.01 } }, actual: { summary: "Final cost $0.01. Actual model cost at least $0.0022 from the tokens the provider reported; cache token usage was not recorded, so this is the recorded-token component, not the full cost, against the model-request estimate of $0.00-$0.01. Not an invoice.", model_usd: 0.002214, model_usd_complete: false, cap_reserved_usd: 0.012504, within: 'unknown' } } })
    // The genuinely-unlisted case separately: recorded calls, no priced model -> honestly unknown, never $0.
    if (id === ALL.holdErr.id) return json({ status: 'failed', error: 'unbounded_fallback_hold', provider_issues: [], cost: { estimate: { total: { min: 0.001, max: 0.01 } }, actual: { summary: '1 model call recorded (368 input / 74 output tokens), but no USD cost could be settled (the served model has no listed price) - the actual cost is unknown, not $0. The model-request estimate was $0.00-$0.01.', model_usd: null, within: 'unknown' } } })
    if (id === ALL.noDisc.id) return json({ status: 'failed', error: 'no_discovery', provider_issues: [] })
    if (id === ALL.budget.id) return json({ status: 'failed', error: 'budget_stopped', provider_issues: [], stop_refusal_reason: 'over_limit' })
    if (id === ALL.legacyBudget.id) return json({ status: 'failed', error: 'budget_stopped', provider_issues: [], stop_refusal_reason: null })
    if (id === ALL.poolStop.id) return json({ status: 'failed', error: 'budget_stopped', provider_issues: [], stop_refusal_reason: 'owner_pool_limit' })
    if (id === ALL.hardCap.id) return json({ status: 'failed', error: 'budget_stopped', provider_issues: [], stop_refusal_reason: 'over_cap' })
  }
  // History can also read a list of the current lead counts.
  if (u.pathname === '/api/campaigns') return json({ campaigns: JOBS.map(j => ({ id: j.id, qualification: { rejected: 0, sourceChecked: j.verified ?? 0, confirmedByYou: 0, needsReview: j.needs_review ?? 0, research: 0, unverified: 0, held: 0, heldResearch: 0, heldResearchSourceChecked: 0 } })) })
  const one = Object.values(ALL).find(j => u.pathname === `/api/campaigns/${j.id}`)
  // The campaign read: stored status (never 'enriching') plus the enrichment marks, and the server's empty_reason.
  if (one) return json({ job: { id: one.id, query: one.query, status: one.status === 'enriching' ? 'done' : one.status, error: one.error, funded_by: one.funded_by, created_at: one.created_at, candidates: one.candidates, verified: one.verified, needs_review: one.needs_review, dropped: one.dropped, enrich_started_at: one.status === 'enriching' ? Math.floor(Date.now() / 1000) - 20 : one.enrich_started_at, enrich_finished_at: null, empty_reason: one.empty_reason, failed_sources: one.failed_sources ?? null, stop_refusal_reason: one.stop_refusal_reason ?? null }, leads: [], messages: [] })
  return json({}, 404)
})
const page = await ctx.newPage()
const shot = async name => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`), fullPage: true }) }
const before = process.env.BEFORE_ONLY === '1'
const problem = kind => [kind, /This search hit a problem\. Try again/, 'Try again', null]
const EXPECT = {
  leads: ['leads', /9 found: 4 source-checked, 1 needs your review, 2 dropped/, null, null],
  dropped: ['all_dropped', /6 found, all dropped by the checks/, 'See why they were dropped', `/app/leads?job_id=${J('b')}`],
  readNone: ['none_extracted', /No candidates were extracted/, 'See what the scan read', `/app/leads?job_id=${J('c')}`],
  noHits: ['none_extracted', /No candidates were extracted/, 'See what the scan read', `/app/leads?job_id=${J('1')}`],
  budget: problem('stopped'),
  failed: problem('failed'),
  old: ['unrecorded', /did not record whether nothing matched or everything was dropped/, 'Run the search again', null],
  ownKey: problem('failed'), trialKey: problem('failed'), unknownKey: problem('failed'),
  enriching: ['enriching', /Finishing - finding contacts and checking fit/, null, null],
  interrupted: ['leads', /5 found: 2 source-checked, 0 need your review, 3 dropped; contacts and fit checks did not finish/, null, null],
  sourceErr: problem('failed'), noDisc: problem('stopped'), holdErr: problem('stopped'),
  legacyBudget: problem('stopped'), poolStop: problem('stopped'), hardCap: problem('stopped'),
}
try {
  // An enriching scan is the active one (#254): Leads opens its progress instead of the history, so the history is
  // checked without it and the enriching outcome is checked on the campaign page and Home.
  JOBS = Object.values(ALL).filter(j => j !== ALL.enriching)
  await page.goto(`${base}/app/leads`, { waitUntil: 'networkidle' })
  await page.getByRole('heading', { name: 'Past scans' }).waitFor({ timeout: 15000 })
  await page.getByRole('heading', { name: 'Past scans' }).scrollIntoViewIfNeeded()
  await shot('history')
  if (!before) {
    const rows = await page.getByTestId('past-scan').evaluateAll(els => els.map(e => ({ q: e.querySelector('[data-testid=past-scan-title]')?.textContent.trim(), kind: e.dataset.outcome, text: e.textContent, detail: e.querySelector('[data-testid=outcome-detail]')?.textContent ?? null, next: e.querySelector('[data-testid=next-step]')?.textContent ?? null, href: e.querySelector('[data-testid=next-step]')?.getAttribute('href') ?? null })))
    for (const [k, [kind, label, next, href]] of Object.entries(EXPECT)) {
      if (k === 'enriching') continue
      const r = rows.find(x => x.q === ALL[k].query); assert.ok(r, k)
      assert.equal(r.kind, kind, k); assert.match(r.text, label, k); assert.equal(r.next, next, k); assert.equal(r.href, href, k)
      if (next && href === null) {
        const row = page.getByTestId('past-scan').filter({ has: page.getByText(ALL[k].query, { exact: true }) })
        assert.ok(await row.getByRole('button', { name: next, exact: true }).isEnabled(), k)
        assert.equal(r.detail, null, k)
      }
    }
    const row = k => rows.find(x => x.q === ALL[k].query)
    assert.equal(row('readNone').detail, READ_NONE, 'the recorded diagnostic is kept: pages were read, nothing extracted')
    assert.equal(row('noHits').detail, NO_HITS, 'truly no search hits reads differently')
    assert.doesNotMatch(rows.map(r => r.text).join(' '), /No matches|scan service had trouble|found no companies|rejected your key/)
    // Pixel evidence per new stop-class card: Past scans scrolls internally, so the single fullPage shot above
    // captures only the first cards. Each new-class card is scrolled into view and captured as a full element
    // shot - the actual rendered card, whole, for inspection.
    if (process.env.SHOTS) for (const k of ['budget', 'legacyBudget', 'poolStop', 'hardCap', 'noDisc', 'holdErr', 'sourceErr']) {
      const card = page.getByTestId('past-scan').filter({ has: page.getByText(ALL[k].query, { exact: true }) })
      await card.scrollIntoViewIfNeeded()
      await card.screenshot({ path: path.join(process.env.SHOTS, `history-${k}.png`) })
    }
  }
  // Campaign page: same outcome, next step and diagnostic, from the campaign read.
  for (const k of ['dropped', 'readNone', 'noHits', 'ownKey', 'trialKey', 'unknownKey', 'enriching', 'interrupted', 'sourceErr', 'noDisc', 'holdErr', 'budget', 'legacyBudget', 'poolStop', 'hardCap']) {
    await page.goto(`${base}/app/campaigns/${ALL[k].id}`, { waitUntil: 'networkidle' })
    const st = page.getByTestId('campaign-status'); await st.waitFor({ timeout: 15000 })
    if (['dropped', 'readNone', 'ownKey', 'sourceErr', 'budget', 'legacyBudget', 'poolStop', 'hardCap', 'noDisc', 'holdErr'].includes(k)) await shot(`campaign-${k}`)
    if (before) continue
    const [kind, label, next, href] = EXPECT[k]
    assert.equal(await st.getAttribute('data-outcome'), kind, k)
    assert.match(await st.textContent(), label, k)
    if (next) {
      const action = st.getByTestId('next-step')
      assert.equal(await action.textContent(), next, k); assert.equal(await action.getAttribute('href'), href, k)
      if (href === null) assert.ok(await st.getByRole('button', { name: next, exact: true }).isEnabled(), k)
    } else assert.equal(await st.getByTestId('next-step').count(), 0, k)
    if (k === 'readNone' || k === 'noHits') assert.equal(await st.getByTestId('outcome-detail').textContent(), ALL[k].empty_reason, k)
  }
  // A finished search should not displace a failed one. Home shows the three most recent failures at most.
  for (const keys of [['leads', 'dropped', 'budget', 'failed', 'interrupted'], ['ownKey', 'trialKey', 'unknownKey', 'enriching'], ['sourceErr', 'noDisc', 'holdErr', 'legacyBudget', 'poolStop', 'hardCap']]) {
    JOBS = keys.map(k => ALL[k])
    await page.goto(`${base}/app`, { waitUntil: 'networkidle' })
    const unfinished = page.getByTestId('unfinished-runs')
    await unfinished.waitFor({ timeout: 10000 })
    const n = Math.min(3, JOBS.filter(j => j.status === 'failed').length)
    const summary = unfinished.locator('summary')
    assert.match(await summary.innerText(), new RegExp(`^${n} recent searches didn’t finish`))
    assert.equal(await unfinished.getByRole('button', { name: 'Try again' }).count(), 0, 'retry requires opening the history first')
    await summary.focus()
    await page.keyboard.press('Enter')
    assert.equal(await unfinished.getByRole('listitem').count(), n)
    assert.equal(await unfinished.getByRole('button', { name: 'Try again' }).count(), n)
    assert.equal((await unfinished.innerText()).match(/A problem interrupted/g)?.length, 1)
    const expected = JOBS.filter(j => j.status === 'failed').slice(0, n)
    for (const [i, item] of (await unfinished.getByRole('listitem').all()).entries()) {
      assert.ok((await item.innerText()).includes(expected[i].query))
      assert.equal((await item.innerText()).match(/Try again/g)?.length, 1)
      assert.equal(await item.locator('time[datetime]').count(), 1)
    }
    assert.doesNotMatch(await unfinished.innerText(), /AI provider|key rejected|spending cap|unbounded|\$/i)
    await shot(`home-${keys[0]}`)
    await summary.click()
    assert.equal(await unfinished.getByRole('listitem').count(), 0)
  }
  // The simplified product deliberately excludes cost internals, even when the status carries a reservation
  // or unknown price. Check all stop classes, preserving the original refusal and cost fixtures.
  for (const k of ['sourceErr', 'holdErr', 'noDisc', 'budget', 'legacyBudget', 'poolStop', 'hardCap']) {
    await page.goto(`${base}/app/leads?job_id=${ALL[k].id}`, { waitUntil: 'networkidle' })
    const failed = page.getByTestId('scan-failure')
    await failed.waitFor({ timeout: 10000 })
    assert.match(await failed.innerText(), /This search did not finish/)
    assert.match(await failed.innerText(), /Try again runs the same search/)
    assert.ok(await failed.getByRole('button', { name: 'Try again' }).isEnabled())
    assert.equal(await page.getByTestId('scan-cost').count(), 0)
    assert.doesNotMatch(await page.locator('main').innerText(), /\$0\.0|cost at least|model call recorded|spend-cap reservation|unbounded_fallback|owner_pool_limit/i)
    await shot(`deep-${k}`)
  }
  assert.deepEqual(writes, [], 'loading writes nothing')
  if (!before) for (const width of [390, 1280]) await checkRecovery(width)
  assert.deepEqual(writes, [], 'no write escaped the isolated action checks')
  console.log(before ? 'screenshots taken (BEFORE_ONLY)' : 'scan outcomes UI check passed: no writes on load, retry, read recovery, rejection and undo on phone and desktop')
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}

// #2256. Only the browser API replies are interrupted. Keep the real page, navigation and controls.
async function checkRecovery(width) {
  const p = await ctx.newPage()
  await p.setViewportSize({ width, height: 844 })
  p.setDefaultTimeout(10000)
  const original = ALL.sourceErr.id
  const recovered = J('recovered-' + width)
  const lead = {
    id: J('lead-' + width), name: '', company: 'Reno Pipe Works', contact: null, company_domain: null,
    signal: 'Reno Pipe Works is hiring plumbers', evidence_excerpt: 'Reno Pipe Works is hiring plumbers',
    source_url: 'https://news.example/hiring', event_date: '2026-10-12', date_status: 'verified',
    confidence: 90, score: 70, review_reason: null, human_confirmed_at: null, human_confirmed_from: null,
    fit: 4, intent: 4, action: 3, why: 'The company is expanding its crew.', enrichments: [], events: [],
  }
  const retryPath = '/api/scan/retry'
  await checkSavedSearch(width, lead)
  await checkClarification(width)
  const decisionPath = `/api/leads/${lead.id}/quarantine`
  const requests = [], keys = [], errors = []
  const saving = Promise.withResolvers()
  let canRead = false, rejects = 0, undos = 0
  p.on('pageerror', e => errors.push(e.message))
  const capture = async label => {
    if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, `recovery-${width}-${label}.png`) })
  }
  await p.route(base + '/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), method = req.method()
    if (method === 'POST' && url.pathname === '/api/track') return receipt(route, [original, recovered])
    if (method === 'GET') {
      if (url.searchParams.get('job_id') === recovered) {
        if (url.pathname === '/api/scan/status') return route.fulfill({ json: { status: 'done', lead_count: 1, query: ALL.sourceErr.query } })
        if (url.pathname === '/api/leads') return canRead
          ? route.fulfill({ json: { job_id: recovered, status: 'done', hidden_count: 0, leads: [lead] } })
          : route.fulfill({ status: 503, json: { error: 'provider_unavailable' } })
      }
      if (url.pathname === `/api/campaigns/${recovered}`) return route.fulfill({ json: { job: { id: recovered }, messages: [], leads: [] } })
      return route.fallback()
    }
    requests.push([method, url.pathname, req.postDataJSON()])
    if (url.pathname === retryPath && method === 'POST') {
      keys.push(req.headers()['idempotency-key'])
      // A lost connection and a truncated acceptance both leave the start unconfirmed.
      if (keys.length === 1) return width === 390
        ? route.fulfill({ status: 202, contentType: 'application/json', body: '{"job_id":' })
        : route.abort('connectionreset')
      return route.fulfill({ status: 202, json: { job_id: recovered } })
    }
    if (url.pathname === decisionPath && method === 'POST') {
      if (++rejects === 1) { await saving.promise; return route.abort('connectionreset') }
      return route.fulfill({ json: { quarantined: true } })
    }
    if (url.pathname === decisionPath && method === 'DELETE') {
      // A 200 that still says rejected must leave Undo available.
      return route.fulfill({ json: { quarantined: ++undos === 1 } })
    }
    return route.abort()
  })
  try {
    await p.goto(`${base}/app/leads?job_id=${original}`, { waitUntil: 'networkidle' })
    const failure = p.getByTestId('scan-failure')
    const retry = failure.getByRole('button', { name: 'Try again', exact: true })
    await retry.evaluate(button => { button.click(); button.click() })
    await failure.getByText(/could not confirm whether it started/i).waitFor()
    assert.equal(await p.getByTestId('monitor-error').count(), 0, 'no unrelated failure competes with the retry')
    assert.equal(keys.length, 1)
    assert.ok(keys[0], 'the retry identifies one operation')
    await capture('interrupted')
    if (width === 390) await p.reload({ waitUntil: 'networkidle' })
    await retry.click()
    await p.waitForURL(`${base}/app/leads?job_id=${recovered}`)
    assert.deepEqual(keys, [keys[0], keys[0]], 'checking the same attempt must reuse its key')
    const reload = p.getByTestId('lead-read-error')
    await reload.waitFor()
    assert.match(await reload.innerText(), /won’t run the search again/)
    assert.doesNotMatch(await p.locator('main').innerText(), /provider_unavailable|source_error/)
    canRead = true
    await reload.getByRole('button', { name: 'Retry loading leads' }).click()
    const row = p.getByTestId('leads-row').filter({ hasText: lead.company })
    await row.getByTestId('open-lead').click()
    assert.equal(requests.length, 2, 'reloading saved leads only reads results')
    const panel = p.getByTestId('lead-panel')
    const reject = panel.getByRole('button', { name: 'Reject', exact: true })
    await reject.click()
    const reason = panel.getByTestId('reject-reason')
    await reason.getByRole('button', { name: 'Wrong industry' }).click()
    const confirm = reason.getByRole('button', { name: 'Confirm reject' })
    await confirm.evaluate(button => { button.click(); button.click() })
    await panel.getByText('Saving your decision…').waitFor()
    assert.ok(await reject.isDisabled(), 'a pending reason cannot be discarded by toggling Reject')
    saving.resolve()
    await reason.getByText(/could not confirm the result/i).waitFor()
    assert.equal(await reason.getByRole('textbox').inputValue(), 'Wrong industry')
    const result = p.getByTestId('card-result')
    assert.equal(await result.count(), 0)
    await capture('reason-retained')
    await confirm.click()
    await result.waitFor()
    await panel.getByTestId('lead-panel-close').click()
    await row.waitFor({ state: 'detached' })
    assert.equal(await result.getAttribute('data-kind'), 'rejected')
    await p.getByTestId('tab-rejected').click()
    await row.waitFor()
    const undo = result.getByRole('button', { name: 'Undo' })
    await undo.click()
    await result.getByText(/couldn’t confirm the change/i).waitFor()
    assert.ok(await row.isVisible())
    await undo.click()
    await result.waitFor({ state: 'detached' })
    await row.waitFor({ state: 'detached' })
    await p.getByTestId('tab-review').click()
    await row.waitFor()
    await capture('restored')
    const retryRequest = ['POST', retryPath, { job_id: original }]
    const rejectRequest = ['POST', decisionPath, { reason: 'Rejected: Wrong industry', feedback_reason: 'wrong_industry' }]
    const undoRequest = ['DELETE', decisionPath, {}]
    assert.deepEqual(requests, [retryRequest, retryRequest, rejectRequest, rejectRequest, undoRequest, undoRequest])
    assert.deepEqual(errors, [])
  } finally {
    saving.resolve()
    await p.close()
  }
}

// A research outage can leave checked leads behind (#2256). Only the explicit
// new-search control may post, and a stop needs confirmation and a receipt.
async function checkSavedSearch(width, lead) {
  const p = await ctx.newPage()
  await p.setViewportSize({ width, height: 844 })
  p.setDefaultTimeout(10000)
  const interrupted = job('saved-' + width, ALL.sourceErr.query, {
    status: 'failed', error: width === 390 ? 'research_interrupted' : 'accounting_uncertain', lead_count: 1,
  })
  const id = interrupted.id, next = J('next-' + width), running = J('active-' + width)
  const requests = [], errors = [], reads = []
  const loading = Promise.withResolvers()
  let readable = false, activeReadable = false, stopping = 0
  p.on('pageerror', e => errors.push(e.message))
  await p.route(base + '/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const jobId = url.searchParams.get('job_id')
    if (req.method() === 'POST' && path === '/api/track') return receipt(route, [id, next, running])
    const json = body => route.fulfill({ json: body })
    if (req.method() === 'GET') {
      if (path === '/api/scan/jobs') return json({ jobs: [interrupted, ALL.leads] })
      if (path === '/api/scan/status') {
        if (jobId === id) return json({ job_id: id, ...interrupted })
        if (jobId === next) return json({ job_id: next, status: 'done', lead_count: 0 })
        if (jobId === running) return json({ job_id: running, status: stopping > 1 ? 'done' : 'running', lead_count: 1, last_progress_at: Math.floor(Date.now() / 1000) - 180 })
      }
      if (path === '/api/leads' && jobId === id) {
        reads.push(jobId)
        if (!readable) return route.fulfill({ status: 503 })
        await loading.promise
        return json({ job_id: id, status: 'failed', leads: [lead] })
      }
      if (path === '/api/leads' && jobId === running) return activeReadable
        ? json({ job_id: running, status: stopping > 1 ? 'done' : 'running', leads: [lead] })
        : route.fulfill({ status: 503 })
      if (path === '/api/leads' && jobId === next) return json({ job_id: next, status: 'done', leads: [] })
      if (path.startsWith('/api/campaigns/')) return json({ messages: [], leads: [] })
      return route.fallback()
    }
    requests.push([req.method(), path, req.postDataJSON(), req.headers()['idempotency-key']])
    if (path === '/api/scan/retry') return json({ job_id: next })
    if (path === '/api/scan/cancel') return ++stopping === 1
      ? route.fulfill({ contentType: 'application/json', body: '{"cancelled":' })
      : json({ cancelled: true, kept_leads: 1, provider_work_stopped: false })
    return route.abort()
  })
  try {
    await p.goto(`${base}/app/leads?latest=1`, { waitUntil: 'domcontentloaded' })
    await p.waitForURL(`${base}/app/leads?job_id=${id}`)
    const note = p.getByTestId('search-interrupted')
    await note.waitFor()
    assert.match(await note.innerText(), /without running the search again/)
    const refresh = p.getByTestId('lead-read-error')
    await refresh.waitFor()
    assert.equal(await note.getByRole('button').count(), 0)
    readable = true
    await refresh.getByRole('button', { name: 'Retry loading leads' }).evaluate(b => { b.click(); b.click() })
    await refresh.getByRole('button', { name: 'Loading…', disabled: true }).waitFor()
    loading.resolve()
    await note.getByRole('link', { name: 'Review saved leads' }).click()
    const row = p.getByTestId('leads-row').filter({ hasText: lead.company })
    await row.getByTestId('open-lead').click()
    await p.getByTestId('lead-panel-close').click()
    assert.deepEqual(reads, [id, id], 'one initial read and one manual read')
    assert.deepEqual(requests, [], 'opening saved leads never starts a new search')
    assert.doesNotMatch(await p.locator('main').innerText(), /accounting_uncertain|research_interrupted/)
    if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, `saved-leads-${width}.png`) })
    if (width === 390) {
      await note.getByRole('button', { name: 'Run search again' }).evaluate(b => { b.click(); b.click() })
      const back = p.getByRole('link', { name: 'View earlier results' })
      await back.waitFor()
      assert.equal(await back.getAttribute('href'), `/app/leads?job_id=${id}`)
      assert.equal(requests.length, 1)
      const [method, endpoint, body, key] = requests.shift()
      assert.deepEqual([method, endpoint, body], ['POST', '/api/scan/retry', { job_id: id }])
      assert.ok(key.startsWith(`retry:${id}:`))
    } else {
      // #2124: a lost step's cost does not block a repeat; the failed search was not charged to the person.
      await note.getByRole('button', { name: 'Run search again' }).waitFor()
      assert.equal(await note.getByRole('link', { name: 'Contact support' }).count(), 0)
    }
    await p.goto(`${base}/app/leads?job_id=${running}`, { waitUntil: 'domcontentloaded' })
    await p.getByTestId('scan-quiet').waitFor()
    await refresh.waitFor()
    activeReadable = true
    await refresh.getByRole('button', { name: 'Retry loading leads' }).click()
    await refresh.waitFor({ state: 'detached' })
    await p.getByRole('link', { name: 'Review saved leads' }).click()
    await row.waitFor()
    const stop = p.getByRole('button', { name: 'Stop this scan' })
    await stop.click()
    await p.getByRole('button', { name: 'Keep searching' }).click()
    await stop.click()
    assert.deepEqual(requests, [], 'reviewing progress or declining to stop makes no changes')
    const confirm = p.getByRole('button', { name: 'Confirm stop' })
    await confirm.evaluate(b => { b.click(); b.click() })
    await p.getByText(/couldn’t confirm the stop/).waitFor()
    assert.equal(stopping, 1)
    assert.ok(await row.isVisible())
    assert.equal(await p.getByTestId('scan-failure').count(), 0)
    await confirm.click()
    await p.getByTestId('partial-result').waitFor()
    assert.ok(await row.isVisible())
    assert.deepEqual(requests.map(r => r.slice(0, 3)), Array(2).fill(['POST', '/api/scan/cancel', { job_id: running }]))
    assert.deepEqual(errors, [])
  } finally {
    loading.resolve()
    await p.close()
  }
}

// An uninterpreted signal is not an empty market. Require a deliberate
// revision, preserve accents and exclusions, and recover a lost response.
async function checkClarification(width) {
  const p = await ctx.newPage()
  await p.setViewportSize({width, height:844})
  p.setDefaultTimeout(10000)
  const original = job('clarify-' + width, 'Recrutement en France, sauf au Canada', {
    status:'failed', error:'buyer_intent_unresolved', lead_count:0,
  })
  const revised = 'Entreprises en France qui recrutent une équipe de vente, sauf au Canada'
  const next = J('revised-' + width)
  const requests = []
  await p.route(base + '/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const id = url.searchParams.get('job_id')
    if (req.method() === 'POST' && path === '/api/track') return receipt(route, [original.id, next])
    const json = body => route.fulfill({json:body})
    if (req.method() === 'GET') {
      if (path === '/api/scan/jobs') return json({jobs:[original]})
      if (path === '/api/scan/status' && id === original.id) return json({...original, job_id:id})
      if (path === '/api/leads' && id === original.id) return json({job_id:id, status:'failed', leads:[]})
      return route.fallback()
    }
    requests.push([path,req.postDataJSON(),req.headers()['idempotency-key']])
    if (path !== '/api/scan/retry' || requests.length === 1) return route.abort()
    return json({job_id:next})
  })
  try {
    await p.goto(base + '/app/leads?job_id=' + original.id)
    const panel = p.getByTestId('scan-clarify')
    const edit = panel.getByRole('textbox')
    const submit = panel.getByRole('button', {name:'Start revised search'})
    assert.equal(await edit.inputValue(),original.query)
    assert.ok(await submit.isDisabled())
    assert.doesNotMatch(await p.locator('main').innerText(),/buyer_intent_unresolved/)
    await edit.fill(revised)
    assert.equal(requests.length,0)
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await submit.evaluate(b => { b.click(); b.click() })
    await panel.getByRole('alert').waitFor()
    assert.ok(await edit.isDisabled())
    assert.equal(requests.length,1)
    await submit.click()
    await p.waitForURL(base + '/app/leads?job_id=' + next)
    assert.equal(requests.length,2)
    assert.deepEqual(requests[0],requests[1])
    assert.deepEqual(requests[0].slice(0,2),['/api/scan/retry',{job_id:original.id,revised_query:revised}])
    assert.ok(requests[0][2].startsWith('retry:' + original.id + ':'))
  } finally {
    await p.close()
  }
}
