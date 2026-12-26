// #1038: verify 15 complete rows on a finished search with an unapproved draft, plus the controls reviewed with that change.
// Run after a production build; SHOTS names an optional directory for the 1440 × 900 capture.
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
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
execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', path.join(dir, 'test/ui/leads-rows-1038-seed.mts'), DB, token, JOB], { cwd: dir, stdio: 'inherit' })
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${pathToFileURL(path.join(dir, 'test/helpers/net-fence.ts')).href}` }, stdio: 'ignore' })
const b = await chromium.launch()
try {
  for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }
  const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  const page = await ctx.newPage()
  await page.goto(`${base}/app/leads?job_id=${JOB}&passive=1`, { waitUntil: 'networkidle' })
  await page.getByTestId('leads-table').waitFor()
  await page.getByTestId('company-list').waitFor()

  const draft = page.getByRole('link', { name: 'Review drafts', exact: true })
  await draft.waitFor()
  assert.equal(await draft.getAttribute('href'), `/app/outreach?job_id=${JOB}`)
  assert.match(await page.getByTestId('tab-review').innerText(), /To decide\s+28/)
  assert.equal(await page.getByTestId('company-list').getByRole('button', { name: 'Show companies' }).count(), 1, 'the company list is folded')
  assert.match(await page.getByTestId('proof-undated-prospects').locator('summary').innerText(), /^6 more kept for research/)
  await page.getByText('Draft written', { exact: true }).waitFor()
  const rows = page.getByTestId('leads-row')
  assert.equal(await rows.count(), 28)

  let fullyVisible = 0
  for (const r of await rows.all()) { const bb = await r.boundingBox(); if (bb && bb.y >= 0 && bb.y + bb.height <= 900) fullyVisible++ }
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'leads-rows-1038-1440.png') })
  assert.ok(fullyVisible >= 15, `15+ rows visible at 1440x900 without scrolling, got ${fullyVisible}`)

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
  console.log(`leads rows 1038 UI check passed: ${fullyVisible} of 28 rows fully visible at 1440x900 with a draft; page, hold reason and consent retained`)
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
