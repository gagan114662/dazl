// #1588: a weekly play names its competitors' LinkedIn pages on the Leads page, in Chromium against the real production build,
// real routes and a persisted SQLite workspace (no API stubs). Proves:
//   1. without dazl Connect the play says "Connect LinkedIn to use this signal" and links to its Settings panel;
//   2. a link that is not a LinkedIn company page or profile, or links not confirmed, are refused in words, and nothing is saved;
//   3. confirmed links are saved on the play; once dazl Connect is paired the notice is gone.
// SCAN_MAX_CONCURRENT=0 and the network fence keep the runner from starting: nothing is searched, read, sent or spent.
// Run: cd web && npm run build && node --experimental-strip-types test/ui/watch-competitors-1588.ui.mjs (SHOTS=<dir> saves screenshots)
import { createRequire } from 'node:module'
import { createHash, randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { pickUiPort } from '../helpers/ui-port.mjs'
import { pairLinkedIn } from '../helpers/li-pair.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { createQueryJob } from '../../lib/scan/store.ts'

const dir = fileURLToPath(new URL('../../', import.meta.url))
const require = createRequire(join(dir, 'package.json'))
const Database = require('better-sqlite3')
assert.ok(existsSync(join(dir, '.next/BUILD_ID')), 'build the actual app before this test')
const root = mkdtempSync(join(tmpdir(), 'dazl-watch-competitors-')), file = join(root, 'app.db')
const db = new Database(file)
const owner = 'fixture-owner', session = randomBytes(32).toString('hex')
const query = 'Sales leaders in Fixtureville weighing a call coaching tool'
const icp = { summary: 'Sales leaders in Fixtureville', who: ['Head of Sales'], industries: ['Software'], sizes: [], where: ['Fixtureville'], signals: ['weighing a call coaching tool'], exclude: [] }
const competitor = 'https://www.linkedin.com/company/fixture-rival/'
const port = pickUiPort(), base = 'http://127.0.0.1:' + port
const shots = process.env.SHOTS
let server, browser
const sleep = ms => new Promise(r => setTimeout(r, ms))
try {
  process.env.DAZL_MASTER_KEY ??= randomBytes(32).toString('base64')
  migrateAllSqlite(db)
  db.prepare("INSERT INTO users(id,email,business_name,sells,website,password_hash,salt,email_verified_at) VALUES (?,?,'Fixture Co','Sales call coaching software','https://fixture.example','x','y',1)").run(owner, owner + '@example.test')
  db.prepare("INSERT INTO organizations(id,name,kind,created_by,created_at) VALUES (?,?,'personal',?,1)").run(owner, owner, owner)
  db.prepare("INSERT INTO memberships(tenant_id,member_id,role,created_at) VALUES (?,?,'owner',1)").run(owner, owner)
  db.prepare('INSERT INTO sessions(id,user_id,active_tenant_id,expires_at) VALUES (?,?,?,unixepoch()+3600)').run(createHash('sha256').update(session).digest('hex'), owner, owner)
  // An inert key record, so the account counts as having its own key (a play repeats only on it). Not a credential.
  db.prepare("INSERT INTO tenant_llm_keys(tenant_id,vendor,ciphertext,last4,validated_at) VALUES (?,'anthropic','fixture-not-credential','0000',1)").run(owner)
  const job = createQueryJob(db, owner, { query, seller: 'Sales call coaching software', icp: JSON.stringify(icp), icpReviewed: true })
  db.prepare("UPDATE scan_jobs SET status='running' WHERE id=?").run(job)
  db.prepare("UPDATE scan_jobs SET status='done', finished_at=unixepoch() WHERE id=?").run(job)
  const watches = () => db.prepare('SELECT query, icp FROM watches WHERE user_id = ?').all(owner)

  server = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: root, DB_PATH: file, DAZL_MASTER_KEY: process.env.DAZL_MASTER_KEY, SCAN_MAX_CONCURRENT: '0', SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0',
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
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } })
  await context.route(u => u.origin !== base, r => r.abort())
  await context.addCookies([{ name: 'dazl_session', value: session, url: base }])
  const open = async () => {
    const page = await context.newPage()
    await page.goto(`${base}/app/leads?job_id=${job}`, { waitUntil: 'networkidle' })
    const profile = page.locator('details', { hasText: 'Profile used' })
    await profile.locator('summary').click()
    const play = profile.getByTestId('watch-competitors')
    await play.waitFor()
    return { page, profile, play }
  }
  const shoot = async (locator, name) => { if (shots) { mkdirSync(shots, { recursive: true }); await locator.screenshot({ path: join(shots, name + '.png') }) } }
  const watch = async page => {
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === '/api/watch' && r.request().method() === 'POST')
    await page.getByRole('button', { name: 'Watch this weekly', exact: true }).click()
    return (await saved).status()
  }

  // 1. Not paired: the notice and its link to the Settings panel that pairs dazl Connect.
  {
    const { page, profile, play } = await open()
    await play.getByTestId('competitor-connect').waitFor()
    assert.equal(await play.getByTestId('competitor-connect').innerText(), 'Connect LinkedIn to use this signal. Connect in Settings')
    assert.equal(await play.getByRole('link', { name: 'Connect in Settings' }).getAttribute('href'), '/app/settings#linkedin-reading')
    await shoot(profile, 'play-competitors-not-connected')
    // 2. Refusals, in words; nothing is saved.
    await play.getByTestId('competitor-targets').fill('https://fixture.example/about')
    await play.getByTestId('competitor-targets-confirm').check()
    assert.equal(await watch(page), 400)
    await profile.getByText('Each competitor must be a LinkedIn company page or profile link, such as https://www.linkedin.com/company/name/.').waitFor()
    await play.getByTestId('competitor-targets').fill(competitor)
    await play.getByTestId('competitor-targets-confirm').uncheck()
    assert.equal(await watch(page), 400)
    await profile.getByText('Tick the box to confirm these are your competitors or experts.').waitFor()
    await shoot(profile, 'play-competitors-unconfirmed')
    assert.deepEqual(watches(), [], 'nothing saved')
    // 3. Confirmed: saved on the play, as the run reads them.
    await play.getByTestId('competitor-targets-confirm').check()
    assert.equal(await watch(page), 200)
    const saved = watches()
    assert.equal(saved.length, 1)
    assert.equal(saved[0].query, query)
    assert.deepEqual(JSON.parse(saved[0].icp).competitor_targets, [competitor])
    console.log('Leads: a play saved its confirmed competitor page; refusals were said in words')
    await page.close()
  }
  {
    await pairLinkedIn(sqliteDb(db), owner, owner, 'America/Toronto', Math.floor(Date.now() / 1000))
    const { page, profile, play } = await open()
    assert.equal(await play.getByTestId('competitor-connect').count(), 0, 'paired: no notice')
    await shoot(profile, 'play-competitors-connected')
    console.log('Leads: with dazl Connect paired the notice is gone')
    await page.close()
  }
  await context.close()
} finally {
  await browser?.close()
  if (server && server.exitCode === null) { server.kill(); await Promise.race([new Promise(resolve => server.once('exit', resolve)), sleep(3000)]) }
  db.close(); rmSync(root, { recursive: true, force: true })
}
