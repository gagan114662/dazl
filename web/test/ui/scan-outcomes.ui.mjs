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
//   4. nothing is written.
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
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1280, height: 1100 } })
await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
await ctx.route('**/*', async route => {
  const req = route.request(); const u = new URL(req.url()); const m = req.method()
  if (u.origin !== base) return route.abort()
  if (!u.pathname.startsWith('/api/')) return route.continue()
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  if (m !== 'GET') writes.push(`${m} ${u.pathname}`)
  if (u.pathname === '/api/scan/jobs') return json({ jobs: JOBS })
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
  console.log(before ? 'screenshots taken (BEFORE_ONLY)' : 'scan outcomes UI check passed: scan records, campaign details, unfinished runs, retry buttons, internal costs hidden and no writes')
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
