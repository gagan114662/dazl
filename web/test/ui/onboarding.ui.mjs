// Rendered check for a new account's Home and the inline sender details on Outreach. NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/onboarding.ui.mjs   (SHOTS=<dir> also saves screenshots)
// Runs the real production build with a throwaway database. /api/settings/profile goes to the REAL route (and that
// temporary database); every other /api/* call is answered from a stub in the browser: no scan, no model call, no key
// check, no email. Off-host requests are aborted. It proves:
//   1. a new account's Home is the conversation (#2552), which links to the website setup; the person can skip that
//      setup to Account without saving or starting a search;
//   2. Outreach asks for sender name and address inline, saves them via PUT /api/outreach/settings, and then shows them.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
// The server runs under test/helpers/net-fence.ts, so it cannot reach any non-loopback host either.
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
let chromium
const notRun = reason => { console.log(`NOT RUN${process.env.SMOKE_ALLOW_SKIP === '1' ? ' (allowed by SMOKE_ALLOW_SKIP=1)' : ''}: ${reason}`); process.exit(process.env.SMOKE_ALLOW_SKIP === '1' ? 0 : 2) }
try { ({ chromium } = require('playwright')) } catch (e) { notRun(e.message.split('\n')[0]) }
if (!existsSync(path.join(dir, '.next/BUILD_ID'))) notRun('no production build (run npm run build first)')
const Database = require('better-sqlite3'); const { createHash, randomBytes } = require('crypto')
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-onboarding-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'),'u1',Math.floor(Date.now()/1000)+3600)
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'),'start','-p',String(port),'-H','127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED:'0', NEWS_SEARCH_ENABLED:'0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i=0;i<100;i++){ try { await fetch(base+'/sign-in'); break } catch { await new Promise(r=>setTimeout(r,200)) } }
const calls = []; const realProfile = []
const state = { sender: null }
const b = await chromium.launch(process.env.DAZL_UI_CHROMIUM ? { executablePath: process.env.DAZL_UI_CHROMIUM } : {}); const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } })
await ctx.addCookies([{ name:'dazl_session', value: token, url: base }])
await ctx.route('**/*', async route => {
  const req = route.request(); const u = new URL(req.url()); const m = req.method()
  if (u.origin !== base) return route.abort()
  if (!u.pathname.startsWith('/api/')) return route.continue()
  calls.push(`${m} ${u.pathname}`)
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  const p = u.pathname
  if (p === '/api/scan/jobs') return json({ jobs: [] })
  // NOT stubbed: the real profile route on the production server and its temporary SQLite database.
  if (p === '/api/settings/profile') { calls.pop(); realProfile.push(m); return route.continue() }
  if (p === '/api/usage') return json({ plan: 'free', scans_used: 0, scan_limit: 10, has_key: false, trial: { funded: true, remaining: 3, cap: 3 } })
  if (p === '/api/scan' && m === 'POST') return json({ error: 'not_expected' }, 418)
  if (p === '/api/scan/status') return json({ status: 'running' })
  if (p === '/api/outreach/settings' && m === 'GET') return json({ gmail: { email: 'me@brightsmile.example', status: 'active', read_granted: false }, sender: state.sender, daily_cap: 20, sent_24h: 0 })
  if (p === '/api/outreach/settings' && m === 'PUT') { state.sender = JSON.parse(req.postData()); return json({ ok: true }) }
  if (p === '/api/outreach') return json({ messages: [{ id: 'm1', to_email: 'owner@dentist.example', subject: 'Your new Dublin location', body: 'Hi Dr. Lee,\n\nCongrats on opening the Dublin office...', status: 'draft', error: null, sent_at: null, send_footer: state.sender ? `${state.sender.sender_name}\n${state.sender.postal_address}\nUnsubscribe: https://dazl.ai/u/...` : null, evidence_state: 'machine', provenance: null }] })
  if (p === '/api/outreach/sequences') return json({ sequences: [], test_addresses: [], status: {}, campaigns: [] })
  return json({}, 404)
})
const page = await ctx.newPage()
const shot = async name => { await page.waitForTimeout(400); if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }) }

// The real empty seller record must not be mistaken for a returning customer.
await page.goto(base + '/app', { waitUntil: 'networkidle' })
await page.getByTestId('talk-log').getByText('Tell me what you sell and who you want to reach.', { exact: false }).waitFor()
assert.equal(new URL(page.url()).pathname, '/app')
await shot('home')
await page.getByRole('link', { name: 'Start from your website instead' }).click()
await page.waitForURL('**/app/welcome')
await page.getByTestId('welcome-next').waitFor()
assert.equal(await page.locator('#welcome-form').getByRole('textbox', { name: 'Website or short introduction' }).count(), 1)
await page.getByTestId('welcome-skip').click()
await page.waitForURL('**/app/settings#account')
await page.getByTestId('sells-panel').waitFor()
assert.ok(realProfile.includes('GET'))
assert.ok(realProfile.every(m => m === 'GET'))
assert.deepEqual(calls.filter(c=>!c.startsWith('GET ')), [], 'skipping setup must not infer, write, start or contact anyone')

await page.goto(base + '/app/outreach', { waitUntil: 'networkidle' }); await shot('outreach')
{
  await page.getByPlaceholder('Your name, as recipients will see it').fill('Dana Smith'); await page.getByPlaceholder(/Mailing address/).fill('1 Main St, Columbus, OH 43004, USA')
  assert.deepEqual(calls.filter(c=>!c.startsWith('GET ')), [], 'the sender has not approved a save yet')
  await page.getByRole('button', { name: 'Save sender details' }).click(); await page.getByText(/Ready to send from/).waitFor(); await shot('outreach-after-sender')
}
assert.deepEqual(state.sender, { sender_name: 'Dana Smith', postal_address: '1 Main St, Columbus, OH 43004, USA', booking_url: '' })
await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
console.log('onboarding UI check passed:', calls.filter(c => !c.startsWith('GET')).join(', '), '| real profile route:', realProfile.join(', '))