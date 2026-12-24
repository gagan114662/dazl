// Rendered check for #1038's first acceptance line: "On dazl.ai /app/leads with 30+ leads, at least 15 lead rows are visible
// without scrolling on a 1440x900 window." NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/leads-rows-1038.ui.mjs   (SHOTS=<dir> saves the 1440x900 screenshot)
// Real production build, throwaway SQLite database seeded by leads-rows-1038-seed.mts with the mix of a real finished
// search, REAL /api routes, server under test/helpers/net-fence.ts, off-host requests aborted. Nothing is written.
// The bare 16-row list in lead-cards.ui.mjs passes with nothing else on the page; a real search also brings the folded company
// list, the research kept with no date, the do-not-call reminder and long hold reasons, and dazl.ai showed 6 rows.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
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

  // The page carries what a real finished search brings, so the count below is read on a real page.
  assert.match(await page.getByTestId('tab-review').innerText(), /To decide\s+28/)
  assert.equal(await page.getByTestId('company-list').getByRole('button', { name: 'Show companies' }).count(), 1, 'the company list is folded')
  assert.match(await page.getByTestId('proof-undated-prospects').locator('summary').innerText(), /^6 more kept for research/)
  assert.equal(await page.getByText('Before calling or texting a U.S. or Canadian number, check consent and do-not-call rules.').count(), 1)
  const rows = page.getByTestId('leads-row')
  assert.equal(await rows.count(), 28)
  assert.ok(await rows.filter({ hasText: 'No confirmed work email' }).count() >= 9, 'long hold reasons are in the list')

  let fullyVisible = 0
  for (const r of await rows.all()) { const bb = await r.boundingBox(); if (bb && bb.y >= 0 && bb.y + bb.height <= 900) fullyVisible++ }
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'leads-rows-1038-1440.png') })
  assert.ok(fullyVisible >= 15, `15+ rows visible at 1440x900 without scrolling, got ${fullyVisible}`)

  // A hold reason cut short on its row's one line is still whole on hover.
  const cut = await page.$$eval('[data-testid="leads-row"] td:last-child', cells => cells
    .filter(td => td.scrollWidth > td.clientWidth + 1 && !td.querySelector('.pill'))
    .filter(td => td.querySelector('[title]')?.getAttribute('title') !== td.textContent.trim()).map(td => td.textContent.trim()))
  assert.deepEqual(cut, [], 'every hold reason cut short shows its whole text on hover')
  console.log(`leads rows 1038 UI check passed: ${fullyVisible} of 28 rows fully visible at 1440x900`)
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
