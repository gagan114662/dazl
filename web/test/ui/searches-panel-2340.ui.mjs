// #2340 Settings > Plan "What used your searches", on the production build against the REAL API (GET /api/usage/searches,
// nothing stubbed): a fresh workspace is told it has no searches this month; with four searches seeded in the shapes the
// runner and the free-search ledger write (a finished free search with one paid step that never reported a cost, a failed free
// search given back, a recurring search still running, a search on the workspace's own connection the person stopped), each
// row says how it started, how it ended, what it used and what was recorded; another workspace's search is not among the rows.
// A link to /app/settings#searches opens the group. NOT part of `npm test`. Run:  cd web && npm run build && node test/ui/searches-panel-2340.ui.mjs  (SHOTS=<dir> saves desktop
// and 390px screenshots of the Plan section). Throwaway database, server under test/helpers/net-fence.ts, synthetic rows only.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { loadPlaywright, newContext, root, startServer } from '../smoke/harness.mjs'
const require = createRequire(path.join(root, 'package.json'))
const { chromium } = loadPlaywright()

const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : null
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const srv = await startServer()
const { base } = srv
let browser
const panel = page => page.getByTestId('searches-panel')
const fits = async page => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `horizontal scroll on ${page.url()}`)
async function shot(page, name) {
  for (const [label, size] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    await page.setViewportSize(size)
    await page.waitForTimeout(150)
    await fits(page)
    // The app scrolls an inner pane, not the window, and an element shot paints only what is in the window: scroll the pane to
    // the top and grow the window to the section's foot first, so the shot holds the whole section.
    const foot = await page.locator('#plan').evaluate(el => { for (const e of document.querySelectorAll('*')) if (e.scrollTop) e.scrollTop = 0; return Math.ceil(el.getBoundingClientRect().bottom) + 24 })
    if (SHOTS) {
      await page.setViewportSize({ width: size.width, height: Math.max(size.height, foot) })
      await page.locator('#plan').screenshot({ path: path.join(SHOTS, `${name}-${label}.png`) })
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 })
}

// The month's rows, in the shapes lib/scan/runner.ts, lib/scan/spend-cap.ts and lib/billing/trial-budget.ts write them.
function seed(dbPath) {
  const Database = require('better-sqlite3')
  const db = new Database(dbPath)
  const now = Math.floor(Date.now() / 1000)
  const monthStart = Math.floor(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) / 1000)
  const at = ago => Math.max(monthStart, now - ago)
  const day = Math.floor(now / 86400)
  const job = (id, tenant, created, status, error, funded, watch) => {
    db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, created_at, attempts, funded_by, watch_id, spend_cap_usd) VALUES (?, ?, 'Example Co', 'logistics', 'Ontario', ?, 1, ?, ?, 3.3333)").run(id, tenant, created, funded, watch)
    db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(id)
    if (status !== 'running') db.prepare('UPDATE scan_jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?').run(status, error, created + 600, id)
  }
  const call = (id, jobId, reserve, actual, status, t) => db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at, settled_at) VALUES (?, 'smoke-user', ?, 1, 'llm.anthropic', ?, ?, ?, ?, ?)").run(id, jobId, reserve, actual, status, t, actual === null ? null : t + 60)
  const reservation = (id, jobId, created, settled) => db.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, settled_at, settled_attempt) VALUES (?, 'smoke-user', ?, 0.30, ?, ?, ?, ?)").run(id, jobId, day, created, settled, settled === null ? null : 1)
  job('j-free', 'smoke-user', at(3600), 'done', null, 'trial', null)
  call('c1', 'j-free', 0.2117, 0.1026, 'settled', at(3590)); call('c2', 'j-free', 0.084666, null, 'reserved', at(3400))
  db.prepare('UPDATE scan_jobs SET spend_cap_reserved_usd = ? WHERE id = ?').run(0.1026 + 0.084666, 'j-free')
  reservation('r1', 'j-free', at(3600), at(2900))
  job('j-failed', 'smoke-user', at(7200), 'failed', 'provider_rejected', 'trial', null)
  reservation('r2', 'j-failed', at(7200), at(6500))
  job('j-watch', 'smoke-user', at(60), 'running', null, 'trial', 'w-weekly')
  reservation('r3', 'j-watch', at(60), null)
  job('j-own-failed', 'smoke-user', at(86400 * 3), 'failed', 'source_error', 'user', null)
  job('j-own', 'smoke-user', at(86400 * 2), 'failed', 'cancelled', 'user', null)
  call('c3', 'j-own', 0.15, 0.0412, 'settled', at(86400 * 2))
  db.prepare('UPDATE scan_jobs SET spend_cap_reserved_usd = 0.0412 WHERE id = ?').run('j-own')
  job('j-other', 'other-tenant', at(30), 'done', null, 'trial', null)
  db.close()
}

try {
  browser = await chromium.launch()
  const page = await (await newContext(browser, srv)).newPage()
  await page.goto(`${base}/app/settings`, { waitUntil: 'networkidle' })
  const group = page.getByTestId('settings-more-plan')
  assert.equal(await group.evaluate(d => d.open), false, 'the group starts closed, like every Settings group')
  await group.locator('summary', { hasText: 'What used your searches this month' }).click()
  await panel(page).locator('h3', { hasText: "This month's searches" }).waitFor()
  assert.equal(await page.getByTestId('searches-summary').textContent(), 'No searches yet this month.')
  assert.equal(await page.getByTestId('searches-row').count(), 0)
  await shot(page, 'searches-empty')

  seed(srv.dbPath)
  await page.goto('about:blank')
  await page.goto(`${base}/app/settings#searches`, { waitUntil: 'networkidle' })
  await page.getByTestId('searches-list').waitFor()
  assert.equal(await page.getByTestId('searches-summary').textContent(),
    '5 searches this month, 1 started by a recurring search. Recorded cost of finished and stopped searches: $0.2285, of which dazl paid $0.1873.')
  assert.equal(await page.getByTestId('searches-reset').textContent(), 'Free searches are per account and do not start again each month. Amounts are what dazl recorded for each search, not an invoice.')
  const rows = await page.getByTestId('searches-row').evaluateAll(els => els.map(el => ({
    result: el.querySelector('[data-testid=searches-result]')?.textContent,
    started: el.querySelector('p span:nth-child(2)')?.firstChild?.textContent?.replace(/ · $/, ''),
    use: el.querySelector('[data-testid=searches-use]')?.textContent ?? null,
    cost: el.querySelector('[data-testid=searches-cost]')?.textContent ?? null,
    href: el.querySelector('a')?.getAttribute('href'),
  })))
  assert.deepEqual(rows, [
    { result: 'Running', started: 'Recurring search', use: 'Holds a free search until it settles', cost: 'Can spend up to its $0.30 limit.', href: '/app/leads?job_id=j-watch' },
    { result: 'Finished', started: 'Started by hand', use: 'Used a free search', cost: 'Recorded cost $0.1873 of a $0.30 limit, including one paid step counted at the $0.0847 set aside because it never reported a cost. Paid by dazl, not you.', href: '/app/leads?job_id=j-free' },
    { result: 'Did not finish', started: 'Started by hand', use: 'Did not use a free search', cost: "You weren't charged.", href: '/app/leads?job_id=j-failed' },
    { result: 'Stopped by you', started: 'Started by hand', use: "Counted in this month's searches", cost: 'Recorded cost $0.0412 of a $3.3333 limit.', href: '/app/leads?job_id=j-own' },
    { result: 'Did not finish', started: 'Started by hand', use: "Not counted in this month's searches", cost: "dazl didn't charge you for this search.", href: '/app/leads?job_id=j-own-failed' },
  ])
  await shot(page, 'searches-month')
  console.log('PASS searches panel (#2340): empty month and a seeded month, desktop and 390px')
} finally {
  await browser?.close()
  srv.stop()
}
