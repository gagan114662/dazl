// #2124: Try again on Home for a failed watch run saved without an offer, in Chromium against the real production build,
// real routes and a persisted SQLite workspace (no API stubs). The run is made by the real scheduler (lib/watch.ts),
// which saves no offer unless one was confirmed for the watch's exact request. Proves:
//   1. Home offers Try again for it, and the click starts the same request again and opens its new search;
//   2. a workspace with nothing saved about what it sells sees why it cannot run, and nothing is queued;
//   3. so does a workspace that saved only its website: a website is not what it sells.
// SCAN_MAX_CONCURRENT=0 and the network fence keep the runner from starting: nothing is searched, sent or spent.
// Run: cd web && npm run build && node --experimental-strip-types test/ui/signed-watch-retry-2124.ui.mjs (SHOTS=<dir> saves screenshots)
import { createRequire } from 'node:module'
import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { pickUiPort } from '../helpers/ui-port.mjs'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { createWatch, runDueWatches } from '../../lib/watch.ts'

const dir = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(join(dir, 'package.json'))
const Database = require('better-sqlite3')
assert.ok(existsSync(join(dir, '.next/BUILD_ID')), 'build the actual app before this test')
const root = mkdtempSync(join(tmpdir(), 'dazl-signed-watch-retry-')), file = join(root, 'app.db')
const db = new Database(file)
const owner = 'fixture-owner', bare = 'fixture-no-offer', siteOnly = 'fixture-site-only'
const sells = 'Bookkeeping for small clinics', site = 'https://fixture.example'
const query = 'Clinics in Fixtureville opening a second site in the past 90 days'
const icp = { summary: 'Clinics in Fixtureville opening a second site', who: ['Practice Manager'], industries: ['Clinics'], sizes: [], where: ['Fixtureville'], signals: ['opening a second site'], exclude: ['franchise chains'] }
const tenants = [owner, bare, siteOnly]
const sessions = Object.fromEntries(tenants.map(id => [id, randomBytes(32).toString('hex')]))
const port = pickUiPort(), base = 'http://127.0.0.1:' + port
const shots = process.env.SHOTS
let server, browser
const sleep = ms => new Promise(r => setTimeout(r, ms))
try {
  migrateAllSqlite(db)
  for (const id of tenants) {
    db.prepare("INSERT INTO users(id,email,business_name,sells,website,password_hash,salt,email_verified_at) VALUES (?,?,'Fixture Co',?,?,'x','y',1)").run(id, id + '@example.test', id === owner ? sells : '', id === bare ? '' : site)
    db.prepare("INSERT INTO organizations(id,name,kind,created_by,created_at) VALUES (?,?,'personal',?,1)").run(id, id, id)
    db.prepare("INSERT INTO memberships(tenant_id,member_id,role,created_at) VALUES (?,?,'owner',1)").run(id, id)
    db.prepare('INSERT INTO sessions(id,user_id,active_tenant_id,expires_at) VALUES (?,?,?,unixepoch()+3600)').run(createHash('sha256').update(sessions[id]).digest('hex'), id, id)
    // An inert key record, so the account counts as having its own key. Not a credential: nothing may call a provider.
    db.prepare("INSERT INTO tenant_llm_keys(tenant_id,vendor,ciphertext,last4,validated_at) VALUES (?,'anthropic','fixture-not-credential','0000',1)").run(id)
  }
  // Each workspace's weekly watch, run once by the scheduler an hour ago, then failed the way #2124's search failed.
  const now = Math.floor(Date.now() / 1000), store = sqliteDb(db), runs = {}
  for (const id of tenants) {
    const { watch } = await createWatch(store, id, query, JSON.stringify(icp), '{"max_usd":0.5}', now - 8 * 86400)
    runs[id] = watch.id
  }
  assert.equal((await runDueWatches(store, { now: now - 3600 })).ran, tenants.length)
  for (const id of tenants) {
    const run = db.prepare('SELECT id, offer, seller FROM scan_jobs WHERE watch_id = ?').get(runs[id])
    assert.deepEqual([run.offer, run.seller], [null, null], 'the scheduler saved the run without an offer')
    db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(run.id)
    db.prepare("UPDATE scan_jobs SET status='failed', error='accounting_uncertain', finished_at=? WHERE id=?").run(now - 3500, run.id)
    runs[id] = run.id
  }
  const jobs = tenant => db.prepare('SELECT id, query, icp, run_budget, offer, offer_set_at, seller, watch_id, status FROM scan_jobs WHERE user_id = ? ORDER BY created_at, id').all(tenant)
  const spending = () => ['scan_spend_calls', 'tenant_spend_pools', 'scan_model_calls'].map(t => db.prepare('SELECT count(*) n FROM ' + t).get().n)
  const spent0 = spending(), bare0 = jobs(bare), siteOnly0 = jobs(siteOnly)

  server = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: root, DB_PATH: file, SCAN_MAX_CONCURRENT: '0', SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0',
      NEXT_TELEMETRY_DISABLED: '1', NODE_OPTIONS: '--import ' + join(dir, 'test/helpers/net-fence.ts') }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  for (const side of [server.stdout, server.stderr]) side.on('data', chunk => { log = (log + chunk).slice(-6000) })
  let online = false
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) break
    try { if ((await fetch(base + '/sign-in', { redirect: 'manual' })).status < 500) { online = true; break } } catch {}
    await sleep(150)
  }
  assert.ok(online, 'Next did not start: ' + log)

  const { chromium } = require('playwright')
  browser = await chromium.launch()
  const signedIn = async tenant => {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } })
    await context.route(u => u.origin !== base, r => r.abort())
    await context.addCookies([{ name: 'dazl_session', value: sessions[tenant], url: base }])
    return context
  }
  // skippedSetup: Home sends an account that has not said what it sells to the setup page until it presses Skip for now.
  const home = async (tenant, { skippedSetup = false } = {}) => {
    const context = await signedIn(tenant)
    if (skippedSetup) await context.addInitScript(() => sessionStorage.setItem('dazl-welcome-skipped', '1'))
    const page = await context.newPage()
    await page.goto(base + '/app', { waitUntil: 'networkidle' })
    const panel = page.getByTestId('unfinished-runs')
    await panel.locator('summary').click()
    await panel.getByText(query).waitFor()
    return { context, page, panel }
  }
  const shoot = async (page, name) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: join(shots, name + '.png'), fullPage: true }) } }

  // 1. The owner's watch run: Try again on Home starts the same request and opens the new search.
  {
    const { context, page, panel } = await home(owner)
    assert.match(await panel.innerText(), /A problem interrupted this search\. Retrying uses the original request\./)
    assert.doesNotMatch(await panel.innerText(), /Retry is unavailable/)
    await shoot(page, 'home-watch-search')
    const retried = page.waitForResponse(r => new URL(r.url()).pathname === '/api/scan/retry' && r.request().method() === 'POST')
    await panel.getByRole('button', { name: 'Try again', exact: true }).click()
    assert.equal((await retried).status(), 202)
    // The button opens the new search at once, which discards the answer's body in the browser: its id is read from the page it opens.
    await page.waitForURL(u => u.pathname === '/app/leads' && /^[a-f0-9]{24}$/.test(u.searchParams.get('job_id') ?? ''))
    const job_id = new URL(page.url()).searchParams.get('job_id')
    await page.waitForLoadState('networkidle')
    await shoot(page, 'leads-after-try-again')
    const all = jobs(owner), again = all.find(j => j.id === job_id)
    assert.equal(all.length, 2)
    assert.equal(again.status, 'pending', 'queued; the runner is off in this test')
    assert.equal(again.query, query)
    assert.deepEqual(JSON.parse(again.icp).exclude, icp.exclude)
    assert.deepEqual(JSON.parse(again.run_budget), { max_usd: 0.5 })
    assert.deepEqual([again.offer, again.offer_set_at, again.seller, again.watch_id], [null, null, `${sells} - ${site}`, null])
    console.log('Home Try again on a watch run saved without an offer started job', job_id, 'with the same request')
    await context.close()
  }
  // 2. A workspace with nothing saved about what it sells: Home sends it to the setup page; once it skips that, the
  // button says why the search can't run again, and nothing is queued.
  {
    const setup = await signedIn(bare), first = await setup.newPage()
    await first.goto(base + '/app')
    await first.waitForURL(u => u.pathname === '/app/welcome')
    await setup.close()
    const { context, page, panel } = await home(bare, { skippedSetup: true })
    const retried = page.waitForResponse(r => new URL(r.url()).pathname === '/api/scan/retry' && r.request().method() === 'POST')
    await panel.getByRole('button', { name: 'Try again', exact: true }).click()
    assert.equal((await retried).status(), 409)
    const alert = panel.getByRole('alert')
    await alert.waitFor()
    assert.equal(await alert.innerText(), 'What you sell is missing or unclear in Settings, so this search can’t run again yet. Update it in Settings, then try again.')
    assert.equal(new URL(page.url()).pathname, '/app')
    await shoot(page, 'home-no-offer-saved')
    assert.deepEqual(jobs(bare), bare0, 'nothing queued')
    console.log('Home Try again without a saved offer said why and started nothing')
    await context.close()
  }
  // 3. A workspace that saved its website and nothing about what it sells: the same answer, and nothing is queued.
  {
    const { context, page, panel } = await home(siteOnly, { skippedSetup: true })
    const retried = page.waitForResponse(r => new URL(r.url()).pathname === '/api/scan/retry' && r.request().method() === 'POST')
    await panel.getByRole('button', { name: 'Try again', exact: true }).click()
    const status = (await retried).status()
    // Whatever the click did (an answer on Home, or a new search on Leads) is on the screenshot before it is checked.
    await Promise.race([panel.getByRole('alert').waitFor(), page.waitForURL(u => u.pathname === '/app/leads')]).catch(() => {})
    await page.waitForLoadState('networkidle')
    await shoot(page, 'home-website-only-saved')
    assert.equal(status, 409, 'a website alone is not an offer to search for')
    assert.equal(await panel.getByRole('alert').innerText(), 'What you sell is missing or unclear in Settings, so this search can’t run again yet. Update it in Settings, then try again.')
    assert.equal(new URL(page.url()).pathname, '/app')
    assert.deepEqual(jobs(siteOnly), siteOnly0, 'nothing queued')
    console.log('Home Try again with only a website saved said why and started nothing')
    await context.close()
  }
  assert.deepEqual(spending(), spent0, 'no provider or spend rows')
} finally {
  await browser?.close()
  if (server && server.exitCode === null) { server.kill(); await Promise.race([new Promise(resolve => server.once('exit', resolve)), sleep(3000)]) }
  db.close(); rmSync(root, { recursive: true, force: true })
}
