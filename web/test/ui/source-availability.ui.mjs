// Rendered check for truthful source availability on Leads (live progress). NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/source-availability.ui.mjs   (SHOTS=<dir> also saves screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts, EVERY /api/* call answered from a
// stub in the browser: no scan runs, no key check. Off-host requests are aborted. Searches are typed on the home page's
// form (GetFoolish/dazl-qa#6), so Leads has no play entry or source checkboxes any more; this opens a running scan by
// its address (/app/leads?job_id=...) and proves:
//   1. the progress view names only the sources this server can use, never an unavailable one, and no longer says
//      "Searching sources...";
//   2. with every primary source off it says so, whatever funds the analysis (enrichment is never called discovery);
//   3. when the availability check fails, the page says it could not check (it never lists sources as usable);
//   4. opening the page sends only a visible-search receipt, with no search mutations.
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-sources-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch())); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt) VALUES ('u1','s@example.test','x','y')").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }


const JOB = 'b'.repeat(24)
const b = await chromium.launch()
async function open({ server = { web_index: false, news: true, websites: true }, usage = { plan: 'free', scans_used: 1, scan_limit: 10, has_key: true, trial: null }, sourcesFail = false } = {}) {
  const writes = []
  const ctx = await b.newContext({ viewport: { width: Number(process.env.WIDTH || 1280), height: 1000 } })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method(); const p = u.pathname
    if (u.origin !== base) return route.abort()
    if (!p.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (m === 'POST' && p === '/api/track') {
      assert.deepEqual(req.postDataJSON(), { event: 'search_view', job_id: JOB, phase: 'view' })
      return json({ ok: true })
    }
    if (m !== 'GET') writes.push(`${m} ${p}`)
    if (p === '/api/scan/sources') return sourcesFail ? json({ error: 'unavailable' }, 503) : json(server)
    if (p === '/api/usage') return json(usage)
    if (p === '/api/settings/profile') return json({ business_name: '', sells: '', website: '', buyer: null })
    if (p === '/api/scan/jobs') return json({ jobs: [] })
    if (p === '/api/scan/status') return json({ status: 'running', lead_count: 0, attempts: 1, max_attempts: 3 })
    return json({}, 404)
  })
  const page = await ctx.newPage()
  await page.goto(`${base}/app/leads?job_id=${JOB}`, { waitUntil: 'networkidle' })
  const run = page.getByTestId('run-sources'); await run.waitFor({ state: 'attached' })
  await page.getByTestId('scan-progress').getByRole('button', { name: 'About this scan' }).click() // the sources line sits behind the progress card's (i)
  await run.waitFor()
  return { ctx, page, writes, run }
}
const shot = async (page, name) => { if (process.env.SHOTS) { await page.getByTestId('run-sources').scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }) } }
try {
  const { ctx, page, writes, run } = await open()
  assert.equal(await run.textContent(), 'Discovery sources this scan can use: News articles. After discovery: Company website enrichment (enrichment only).')
  assert.doesNotMatch(await run.textContent(), /X posts|Web search index/, 'unavailable sources are not named')
  assert.equal(await page.getByText('Searching sources...').count(), 0)
  assert.equal(await page.getByText(/every scan searches|searches:/i).count(), 0, 'no "every scan searches" claim')
  assert.equal(await page.getByTestId('source-availability').count(), 0, 'Leads has no play entry source list')
  assert.deepEqual(writes, [], 'opening a running scan never mutates the scan')
  await shot(page, 'progress')
  await ctx.close()
  // All primary sources OFF is not repaired by BYOK, funded trials, or enrichment-only crawl.
  for (const [label, usage] of [
    ['byok', { has_key: true }],
    ['trial', { has_key: false, trial: { funded: true, remaining: 2 } }],
    ['no-key', { has_key: false, trial: null }],
  ]) {
    const off = await open({ server: { web_index: false, news: false, websites: false }, usage })
    assert.match(await off.run.textContent(), /no usable primary discovery source/)
    assert.doesNotMatch(await off.run.textContent(), /Web research with your AI key/)
    await shot(off.page, `all-off-${label}-progress`)
    await off.ctx.close()
  }
  const enrichmentOnly = await open({ server: { web_index: false, news: false, websites: true } })
  assert.equal(await enrichmentOnly.run.textContent(), 'Discovery sources this scan can use: no usable primary discovery source. After discovery: Company website enrichment (enrichment only).')
  await shot(enrichmentOnly.page, 'enrichment-only'); await enrichmentOnly.ctx.close()
  // The checks could not load: say so, list nothing as usable.
  const failed = await open({ sourcesFail: true })
  assert.equal(await failed.run.textContent(), 'Could not check which sources this scan can use.')
  await shot(failed.page, 'unknown')
  await failed.ctx.close()
  console.log('source availability UI check passed: the progress view names only usable sources, says when none is usable, and says so when the check fails')
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
