// #1038 requires 15 complete rows on the first screen of a finished search, even with a draft and warning details.
// Run after a production build; SHOTS names an optional directory for the 1440 × 900 capture.
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pickUiPort } from '../helpers/ui-port.mjs'
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(dir, 'package.json'))
const notRun = reason => { console.log(`NOT RUN${process.env.SMOKE_ALLOW_SKIP === '1' ? ' (allowed by SMOKE_ALLOW_SKIP=1)' : ''}: ${reason}`); process.exit(process.env.SMOKE_ALLOW_SKIP === '1' ? 0 : 2) }
let chromium
try { ({ chromium } = require('playwright')) } catch (e) { notRun(e.message.split('\n')[0]) }
if (!existsSync(path.join(dir, '.next/BUILD_ID'))) notRun('no production build (run npm run build first)')
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-rows1038-')); const DB = path.join(tmp, 'app.db')
const token = randomBytes(32).toString('hex'), JOB = 'd'.repeat(24)
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
let srv, stopped, b
try {
  execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(dir, 'test/ui/leads-rows-1038-seed.mts'), DB, token, JOB], { cwd: dir, stdio: 'inherit' })
  srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${pathToFileURL(path.join(dir, 'test/helpers/net-fence.ts')).href}` }, stdio: ['ignore', 'pipe', 'inherit'] })
  stopped = new Promise(resolve => srv.once('close', resolve))
  const lines = createInterface({ input: srv.stdout })
  let startupError
  srv.once('error', error => { startupError = error; lines.close() })
  const deadline = AbortSignal.timeout(15000)
  deadline.addEventListener('abort', () => lines.close(), { once: true })
  let started = false
  for await (const line of lines) {
    if (line.includes('Ready in ')) { started = true; break }
  }
  srv.stdout.resume()
  if (!started) throw new Error('Next did not announce readiness', { cause: startupError })
  b = await chromium.launch()
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  const page = await ctx.newPage()
  // Use the saved source-review rows as the read-only holds a company-first response would return separately.
  await page.route(`${base}/api/leads?*`, async route => {
    const response = await route.fetch()
    const body = await response.json()
    const held = body.leads.filter(lead => lead.review_reason === 'source_review_required')
    const ids = new Set(held.map(lead => lead.id))
    body.held = held.map(({ id, company, source_url, signal, event_date, review_reason }) => ({ id, company, source_url, signal, event_date, hold_reason: review_reason }))
    body.leads = body.leads.filter(lead => !ids.has(lead.id))
    await route.fulfill({ response, json: body })
  })
  await page.goto(`${base}/app/leads?job_id=${JOB}&passive=1`, { waitUntil: 'domcontentloaded' })
  await page.getByTestId('leads-table').waitFor()
  await page.getByTestId('company-list').waitFor()

  const draft = page.getByRole('link', { name: 'Review drafts', exact: true })
  await draft.waitFor()
  assert.equal(await draft.getAttribute('href'), `/app/outreach?job_id=${JOB}`)
  assert.match(await page.getByTestId('tab-review').innerText(), /To decide\s+28/)
  assert.equal(await page.getByTestId('company-list').getByRole('button', { name: 'Show companies' }).count(), 1, 'the company list is folded')
  assert.match(await page.getByTestId('proof-undated-prospects').locator('summary').innerText(), /^4 more kept for research/)
  await page.getByText('Draft written', { exact: true }).waitFor()
  const rows = page.getByTestId('leads-row')
  assert.equal(await rows.count(), 28)

  const noticeIds = ['partial-result', 'enrich-interrupted', 'scan-provider-issues', 'held-candidates', 'enrich-held']
  for (const id of noticeIds) await page.getByTestId(id).waitFor()
  let fullyVisible = 0
  for (const r of await rows.all()) { const bb = await r.boundingBox(); if (bb && bb.y >= 0 && bb.y + bb.height <= 900) fullyVisible++ }
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'leads-rows-1038-1440.png') })
  assert.ok(fullyVisible >= 15, `15+ rows visible at 1440x900 without scrolling, got ${fullyVisible}`)

  const warnings = page.getByRole('link', { name: 'Search warnings · 2 held by checks · Contact lookups held' })
  await warnings.focus()
  await warnings.press('Enter')
  const details = page.getByRole('region', { name: 'Search warnings and held results' })
  await page.waitForFunction(() => document.activeElement?.id === 'search-warnings')
  assert.equal(new URL(page.url()).hash, '#search-warnings')
  assert.ok(await details.evaluate(section => !!(document.querySelector('[data-testid="leads-table"]').compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING)), 'the warning section follows the table in reading order')
  for (const id of noticeIds) await details.getByTestId(id).waitFor()
  await details.getByText(/Apollo rate limit reached during this scan/).waitFor()
  assert.equal(await details.getByRole('link', { name: 'Read source' }).count(), 2)
  assert.equal(await details.getByRole('button', { name: 'Retry lookup' }).isDisabled(), true)
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'leads-warnings-1038-1440.png') })

  const reminder = page.getByRole('button', { name: 'Calling and texting consent' })
  await reminder.focus()
  await page.getByRole('tooltip').filter({ hasText: 'Before calling or texting a U.S. or Canadian number, check consent and do-not-call rules.' }).waitFor()

  const reason = 'No confirmed work email'
  const clipped = rows.filter({ has: page.locator('td:last-child').getByText(reason, { exact: true }) }).first()
  const status = clipped.locator('td:last-child')
  assert.ok(await status.evaluate(td => td.scrollWidth > td.clientWidth), 'the chosen hold reason is clipped in its compact cell')
  assert.equal(await status.getByText(reason, { exact: true }).getAttribute('title'), reason)
  const opener = clipped.getByTestId('open-lead')
  await opener.focus()
  await opener.press('Enter')
  const hold = page.getByTestId('lead-panel').getByTestId('lead-hold-reason')
  await hold.waitFor()
  assert.equal(await hold.innerText(), reason)

  const delayed = await ctx.newPage()
  let releaseLeads
  const holdLeads = new Promise(resolve => { releaseLeads = resolve })
  await delayed.route('**/api/leads?*', async route => { await holdLeads; await route.continue() })
  await delayed.goto(`${base}/app/leads?job_id=${JOB}&passive=1`, { waitUntil: 'domcontentloaded' })
  const companies = delayed.getByTestId('company-list')
  try {
    await companies.getByRole('button', { name: 'Next', exact: true }).click()
    await companies.getByText(/^51 to /).waitFor()
  } finally { releaseLeads() }
  await delayed.getByTestId('leads-table').waitFor()
  await companies.getByRole('button', { name: 'Show companies' }).click()
  await companies.getByText(/^51 to /).waitFor()
  console.log(`leads rows 1038 UI check passed: ${fullyVisible} of 28 rows fully visible at 1440x900 with a draft and warnings; warning link, company page, hold reason and consent retained`)

  // #1038 review: failed recovery belongs above saved rows; only current rejection details belong behind a warning link.
  const problems = []
  for (const scenario of ['failed', 'undone', 'unreadable', 'rejected']) {
    const check = await ctx.newPage()
    await check.route('**/api/scan/status?*', async route => {
      const response = await route.fetch()
      const body = await response.json()
      await route.fulfill({ response, json: { ...body, outcome: null, provider_issues: [], enrichment: null,
        status: scenario === 'failed' ? 'failed' : 'done', error: scenario === 'failed' ? 'research_interrupted' : null,
        quality: { ...body.quality, drop_reasons: { previously_rejected: 1 } } } })
    })
    await check.route('**/api/enrich/held', route => route.fulfill({ json: { held: [] } }))
    await check.route('**/api/scan/rejected?*', route => route.fulfill(scenario === 'unreadable' ? { status: 503 } : {
      json: { left_out: scenario === 'rejected' ? [{ company: 'Elm Dental Group', why: 'wrong location', lead_id: 'a'.repeat(24), found: 1 }] : [], partial: false, can_undo: true },
    }))
    const rejection = scenario !== 'failed' && check.waitForResponse('**/api/scan/rejected?*')
    await check.goto(`${base}/app/leads?job_id=${JOB}&passive=1`, { waitUntil: 'domcontentloaded' })
    await check.getByTestId('leads-row').first().waitFor()
    if (rejection) await rejection
    const link = check.locator('a[href="#search-warnings"]')
    if (scenario === 'failed') {
      const recovery = check.getByTestId('search-interrupted')
      await recovery.getByRole('button', { name: 'Run search again' }).waitFor()
      const above = await recovery.evaluate(node => !!(node.compareDocumentPosition(document.querySelector('[data-testid="leads-table"]')) & Node.DOCUMENT_POSITION_FOLLOWING))
      if (!above || await link.count()) problems.push('failed search: retry must precede saved rows, without a warning link')
    } else if (scenario === 'rejected') {
      await link.click()
      await check.getByRole('region', { name: 'Search warnings and held results' }).getByRole('button', { name: 'Undo rejection of Elm Dental Group' }).waitFor()
    } else if (await link.count() || await check.locator('#search-warnings').count()) {
      problems.push(`${scenario} rejection: no warning link or heading without details`)
    }
    if (process.env.SHOTS && (scenario === 'failed' || scenario === 'undone')) await check.screenshot({ path: path.join(process.env.SHOTS, `leads-${scenario}-1038-1440.png`) })
    await check.close()
  }
  assert.deepEqual(problems, [])
  console.log('Failed-search retry precedes the saved rows. Only a current rejection adds a warning link and reachable Undo.')
} finally {
  try { await b?.close() } finally {
    srv?.kill()
    await stopped
    rmSync(tmp, { recursive: true, force: true })
  }
}
