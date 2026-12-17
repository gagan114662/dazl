// Rendered check for the Leads page with no scan open: one primary action (the search box's "Start search" here, where no
// home page site is in front of the server; the "New search" link to the home page's form where it is, GetFoolish/dazl-qa#6,
// checked in research-not-review.ui.mjs), everything else under "More sources". NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/find-leads.ui.mjs   (SHOTS=<dir> also saves screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts, EVERY /api/* call answered from a
// stub in the browser: no scan runs, no key check, nothing is imported. Off-host requests are aborted. It proves:
//   1. the page has one primary control, the one-sentence search box, and none of the removed form's fields; the
//      secondary sources are not on screen until "More sources" is opened;
//   2. inside it: Review a source and Companies posting roles; no source checkboxes (sources are chosen with the search);
//   3. a free account does not see the Pro-only imports, only one line saying where they are; a Pro account does;
//   4. without a saved offer, search stays disabled and points to setup;
//   5. opening the page and the drawers writes nothing.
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-findleads-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const b = await chromium.launch()
async function open(plan, sells = 'Commercial cleaning') {
  const writes = []
  const ctx = await b.newContext({ viewport: { width: 1280, height: 1000 } })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method(); const p = u.pathname
    if (u.origin !== base) return route.abort()
    if (!p.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (m !== 'GET') writes.push(`${m} ${p}`)
    if (p === '/api/settings/profile') return json({ sells })
    if (p === '/api/usage') return json({ plan, scans_used: 1, scan_limit: 10, has_key: true, trial: null })
    if (p === '/api/scan/jobs') return json({ jobs: [] })
    return json({}, 404)
  })
  const page = await ctx.newPage()
  await page.goto(`${base}/app/leads`, { waitUntil: 'networkidle' })
  await page.getByTestId('play-settings').locator('summary').first().click() // sources live in the closed "Settings for this play" drawer
  return { ctx, page, writes }
}
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }) }
try {
  // Free account.
  const { ctx, page, writes } = await open('free')
  const more = page.getByTestId('more-sources')
  await more.waitFor()
  await shot(page, 'leads')
  const main = page.locator('main')
  assert.deepEqual((await main.locator('.btn-primary:visible').allTextContents()).map(t => t.trim()), ['Start search'], 'one primary action')
  const box = page.getByTestId('new-search-box').getByTestId('app-search-start')
  assert.equal(await box.locator('textarea, input, select').count(), 1, 'a saved offer is not asked for again')
  assert.ok(await box.getByRole('textbox', { name: 'Who do you want to reach?', exact: true }).isVisible())
  assert.ok(await box.getByRole('button', { name: 'Start search' }).isEnabled(), 'a saved offer enables search')
  assert.equal(await page.getByTestId('new-search-box').getByTestId('new-search').count(), 0, 'no link to a home page form that is not in front of this server')
  assert.equal(await main.locator('#play').count(), 0, 'the removed search form is not on Leads')
  assert.equal(await page.getByRole('button', { name: 'Find leads' }).count(), 0, 'no Find leads button on Leads')
  assert.equal(await page.getByText('Bulk import company domains (Pro)').count(), 0)
  assert.equal(await more.locator('details > summary').first().isVisible(), false, 'the secondary sources are not on screen until More sources is opened')
  await more.locator('summary').first().click()
  assert.equal(await more.locator('details > summary').count() >= 2, true, 'Review a source and Companies posting roles are inside More sources')
  assert.equal(await more.locator('input[type=checkbox]').count(), 0, 'no source checkboxes: sources are chosen with the search')
  assert.equal(await more.getByText('Bulk import company domains (Pro)').count(), 0)
  assert.equal(await more.getByText('Import post commenters (Pro)').count(), 0)
  // GetFoolish/dazl-qa#2: Pro cannot be bought during the beta, so the note says so and links to no plan
  assert.match(await more.getByTestId('pro-sources-note').textContent(), /on the Pro plan\. Pro is not on sale during the beta\./)
  assert.equal(await more.getByTestId('pro-sources-note').getByRole('link').count(), 0)
  await shot(page, 'more-sources-free')
  assert.deepEqual(writes, [], 'nothing written')
  await ctx.close()
  // Pro account: the imports are there.
  const pro = await open('pro')
  const more2 = pro.page.getByTestId('more-sources'); await more2.waitFor(); await more2.locator('summary').first().click()
  assert.equal(await more2.getByText('Bulk import company domains (Pro)').isVisible(), true)
  assert.equal(await more2.getByText('Import post commenters (Pro)').isVisible(), true)
  assert.equal(await more2.getByTestId('pro-sources-note').count(), 0)
  await shot(pro.page, 'more-sources-pro')
  assert.deepEqual(pro.writes, [], 'opening Pro sources writes nothing')
  await pro.ctx.close()
  const fresh = await open('free', '')
  const form = fresh.page.getByTestId('app-search-start')
  assert.ok(await form.getByRole('button', { name: 'Start search' }).isDisabled(), 'a missing offer blocks search')
  const setup = form.getByTestId('needs-offer').getByRole('link', { name: 'Set it up' })
  assert.ok(await setup.isVisible())
  assert.equal(await setup.getAttribute('href'), '/app/welcome')
  assert.deepEqual(fresh.writes, [], 'opening Leads without a saved offer writes nothing')
  await fresh.ctx.close()
  console.log('leads entry UI check passed: one primary action (the search box), none of the removed form; More sources truthful for free and pro; nothing written')
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
