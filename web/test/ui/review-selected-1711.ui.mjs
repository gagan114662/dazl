// Rendered check for the Outreach "Review drafts" selection (#1711): select eligible drafts, review them, approve or skip.
// NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/review-selected-1711.ui.mjs   (SHOTS=<dir> saves screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts, and EVERY /api/* call answered from a
// stub in the browser: no draft is really approved, nothing is sent. Off-host requests are aborted.
// It runs at a desktop width and a phone width (390 px, touch). It proves:
//   1. only eligible drafts are offered for selection; an unverified draft is not in the count;
//   2. "Select all eligible drafts" selects the two eligible drafts, and "Review selected" lists exactly their recipients;
//   3. Cancel writes nothing;
//   4. Approve sends one revision-checked POST per selected draft (action approve_copy, the loaded draft_revision), no send;
//   5. the phone width has no horizontal overflow in the review section, and its controls are reachable.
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-review-selected-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const msg = (id, to_email, subject, over = {}) => ({ id, lead_id: 'l' + id.slice(1), to_email, subject, body: 'Hi there, a short note.', status: 'draft', error: null, sent_at: null, created_at: 1, test: 0, draft_revision: 1, approval_revision: null, approval_hold: null, evidence_state: 'machine', currentness_held: false, provenance: null, send_footer: null, ...over })
const ELIGIBLE_A = msg('a'.repeat(24), 'hello@brightdental.example', 'Bright Dental: a note')
const ELIGIBLE_G = msg('7'.repeat(24), 'hello@grovedental.example', 'Grove Dental: a note')
const UNVERIFIED = msg('c'.repeat(24), 'info@lakeside.example', 'Lakeside: a note', { evidence_state: 'unverified' })
const MSGS = [ELIGIBLE_A, ELIGIBLE_G, UNVERIFIED]
const writes = []
const b = await chromium.launch()
async function session(viewport, extra = {}) {
  const ctx = await b.newContext({ viewport, ...extra })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method()
    if (u.origin !== base) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (m === 'POST' && u.pathname === '/api/track') return route.fulfill({ status: 204 })
    if (m !== 'GET') writes.push({ method: m, path: u.pathname, body: req.postData() })
    if (u.pathname === '/api/outreach/sequences') return json({ sequences: [], status: {}, test_addresses: [], campaigns: [], gates: [{ id: 'gmail', ok: true, scope: 'tenant' }, { id: 'read_consent', ok: true, scope: 'tenant' }] })
    if (u.pathname === '/api/outreach/settings') return json({ mailbox: null })
    if (u.pathname === '/api/outreach' && m === 'GET') return json({ messages: MSGS })
    if (u.pathname.startsWith('/api/outreach/') && m === 'POST') {
      const id = u.pathname.split('/').pop(); const { action } = JSON.parse(req.postData())
      const row = MSGS.find(x => x.id === id)
      if (row && action === 'approve_copy') row.status = 'approved'
      return json({ ok: true, id, status: row?.status })
    }
    return json({}, 404)
  })
  return { ctx, page: await ctx.newPage() }
}
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`), fullPage: true }) }
const section = page => page.getByRole('region', { name: 'Review drafts' })

async function run(label, viewport, extra) {
  const { ctx, page } = await session(viewport, extra)
  try {
    writes.length = 0
    for (const m of MSGS) { m.status = 'draft' }
    await page.goto(`${base}/app/outreach`, { waitUntil: 'networkidle' })
    const sec = section(page)
    await sec.waitFor({ timeout: 15000 })
    const all = sec.getByRole('checkbox', { name: /Select all eligible drafts/ })
    assert.match(await all.locator('xpath=..').innerText(), /Select all eligible drafts \(2\)/, `${label}: two eligible drafts`)
    assert.equal(await page.getByRole('checkbox', { name: /Select draft to info@lakeside/ }).count(), 0, `${label}: an unverified draft is not selectable`)
    await all.check()
    const review = sec.getByRole('button', { name: 'Review selected (2)' })
    await review.click()
    const list = sec.getByRole('list')
    assert.match(await list.innerText(), /hello@brightdental\.example[\s\S]*hello@grovedental\.example/, `${label}: the review lists the two recipients`)
    await shot(page, `${label}-review`)
    if (extra.isMobile) {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
      assert.ok(overflow <= 0, `${label}: no horizontal overflow (${overflow}px)`)
    }
    // Cancel writes nothing.
    await sec.getByRole('button', { name: 'Cancel' }).click()
    assert.equal(await all.isChecked(), false, `${label}: cancel clears the selection`)
    assert.equal(await sec.getByRole('button', { name: 'Review selected (2)' }).count(), 0, `${label}: no review open after cancel`)
    assert.deepEqual(writes, [], `${label}: cancel sends nothing`)
    // Approve sends one revision-checked request per selected draft; nothing is sent.
    await all.check()
    await review.click()
    await sec.getByRole('button', { name: 'Approve 2' }).click()
    await page.getByText('Approved 2 of 2. No emails sent.').waitFor({ timeout: 10000 })
    const approves = writes.map(w => ({ ...w, body: JSON.parse(w.body) }))
    assert.deepEqual(approves.map(w => w.path).sort(), [`/api/outreach/${ELIGIBLE_A.id}`, `/api/outreach/${ELIGIBLE_G.id}`].sort(), `${label}: one request per selected draft`)
    for (const w of approves) assert.deepEqual(w.body, { action: 'approve_copy', words_rev: 1 }, `${label}: revision-checked approval, no send`)
    await shot(page, `${label}-approved`)
    console.log(`${label}: passed`)
  } finally {
    await ctx.close()
  }
}
try {
  await run('desktop-1280', { width: 1280, height: 900 }, {})
  await run('phone-390', { width: 390, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
  console.log('review selected UI check passed: desktop and phone: eligible-only selection, review list, cancel writes nothing, revision-checked approval, no send')
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
