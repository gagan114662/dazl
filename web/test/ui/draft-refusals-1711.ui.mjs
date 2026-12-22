// Rendered check for #1711 ("Draft editor and approve flow: silent failures"): when the session has ended or the role may
// only view, a draft's save, approve, skip and a review of selected drafts say so and what to do next, and an open
// edit keeps its words. NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/draft-refusals-1711.ui.mjs   (SHOTS=<dir> saves screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts, and EVERY /api/* call answered in the
// browser: nothing is saved, approved or sent. The refusal bodies are the routes' own: 401 { error: 'Not signed in' } was
// read from dazl.ai signed out; 403 { error: 'forbidden', needs: 'operate' } is lib/workspace-access.ts denied().
// It runs at 1280 px and at the 389 px phone width #1711 was reported at. Each case is photographed before it is checked,
// so a run on code without the fix still leaves its pictures. Exit 1 on a failed expectation. Missing playwright or
// build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pickUiPort } from '../helpers/ui-port.mjs'
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const require = createRequire(path.join(dir, 'package.json'))
const notRun = reason => { console.log(`NOT RUN${process.env.SMOKE_ALLOW_SKIP === '1' ? ' (allowed by SMOKE_ALLOW_SKIP=1)' : ''}: ${reason}`); process.exit(process.env.SMOKE_ALLOW_SKIP === '1' ? 0 : 2) }
let chromium
try { ({ chromium } = require('playwright')) } catch (e) { notRun(e.message.split('\n')[0]) }
if (!existsSync(path.join(dir, '.next/BUILD_ID'))) notRun('no production build (run npm run build first)')
const Database = require('better-sqlite3'); const { createHash, randomBytes } = require('crypto')
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-draft-refusals-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const SIGNED_OUT = [401, { error: 'Not signed in' }]
const VIEW_ONLY = [403, { error: 'forbidden', needs: 'operate' }]
const draft = (id, to_email, subject) => ({ id, lead_id: 'l' + id.slice(1), to_email, subject, body: 'Hi Dana, I saw the clinic opened a second location this month. We set up front-desk phones for new sites. Open to a short call?', status: 'draft', error: null, sent_at: null, created_at: 1, test: 0, draft_revision: 2, approval_revision: null, approval_hold: null, evidence_state: 'machine', currentness_held: false, provenance: null, send_footer: null })
const A = draft('a'.repeat(23) + '1', 'dana@northside-clinic.example', 'Phones for your second location')
const B = draft('b'.repeat(23) + '2', 'office@harbourview-dental.example', 'Front-desk phones for the new office')

const failures = []
const check = (ok, label) => { if (ok) console.log(`PASS ${label}`); else { console.log(`FAIL ${label}`); failures.push(label) } }
const b = await chromium.launch()

// writes: the refusal every write gets; reads: whether reads stop too (an ended session refuses everything).
async function open(viewport, extra, { writes, readsRefused }) {
  const ctx = await b.newContext({ viewport, ...extra })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  const sent = []
  let loaded = false
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method()
    if (u.origin !== base) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (m === 'POST' && u.pathname === '/api/track') return route.fulfill({ status: 204 })
    if (m !== 'GET') { sent.push({ method: m, path: u.pathname, body: req.postData() }); return json(writes[1], writes[0]) }
    if (loaded && readsRefused) return json(SIGNED_OUT[1], SIGNED_OUT[0])
    if (u.pathname === '/api/outreach/sequences') return json({ sequences: [], status: {}, test_addresses: [], campaigns: [], gates: [{ id: 'gmail', ok: true, scope: 'tenant' }, { id: 'read_consent', ok: true, scope: 'tenant' }] })
    if (u.pathname === '/api/outreach/settings') return json({ mailbox: null })
    if (u.pathname === '/api/outreach') return json({ messages: [A, B] })
    return json({}, 404)
  })
  const page = await ctx.newPage()
  await page.goto(`${base}/app/outreach`, { waitUntil: 'networkidle' })
  await page.getByRole('region', { name: 'Review drafts' }).waitFor({ timeout: 15000 })
  loaded = true
  return { ctx, page, sent, card: page.locator(`#draft-${A.id}`) }
}
const shot = async (target, name) => { if (process.env.SHOTS) await target.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }) }
// A draft stays busy until its action and the list read after it have both answered.
const settled = page => page.waitForFunction(id => document.getElementById('draft-' + id)?.getAttribute('aria-busy') === 'false', A.id, { timeout: 10000 })
const overflow = page => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
const textOf = async locator => (await locator.innerText()).replace(/\s+/g, ' ').trim()

async function saveRefused(label, viewport, extra, writes, expected, signIn) {
  const { ctx, page, sent, card } = await open(viewport, extra, { writes, readsRefused: writes === SIGNED_OUT })
  try {
    await card.getByRole('button', { name: 'Edit', exact: true }).click()
    const subject = card.getByRole('textbox', { name: 'Subject' })
    await subject.fill('Phones for your second clinic')
    await card.getByRole('button', { name: 'Save', exact: true }).click()
    const alert = card.getByRole('alert')
    await alert.waitFor({ timeout: 10000 })
    await settled(page)
    await shot(card, `${label}`)
    check(sent.length === 1 && sent[0].method === 'PATCH', `${label}: one save was tried`)
    check(await textOf(alert) === expected, `${label}: the editor says "${expected}" (shown: "${await textOf(alert)}")`)
    check(await subject.inputValue() === 'Phones for your second clinic', `${label}: the edited subject is still in the field`)
    const link = alert.getByRole('link', { name: 'Sign in in a new tab' })
    if (signIn) {
      check(await link.count() === 1 && await link.getAttribute('href') === '/sign-in' && await link.getAttribute('target') === '_blank',
        `${label}: a sign-in link opens in a new tab, so the open edit is not lost`)
    } else check(await link.count() === 0, `${label}: no sign-in link when the session is fine`)
    if (extra.isMobile) check(await overflow(page) <= 0, `${label}: no horizontal overflow`)
  } finally { await ctx.close() }
}

async function rowRefused(label, viewport, extra, writes, button, expected) {
  const { ctx, page, sent, card } = await open(viewport, extra, { writes, readsRefused: writes === SIGNED_OUT })
  try {
    await card.getByRole('button', { name: button, exact: true }).click()
    const line = card.locator('p[role="status"]').filter({ hasText: /\S/ }).first()
    await line.waitFor({ timeout: 10000 })
    await settled(page)
    await shot(card, `${label}`)
    check(sent.length === 1, `${label}: one request was tried`)
    check(await textOf(line) === expected, `${label}: the draft says "${expected}" (shown: "${await textOf(line)}")`)
    if (extra.isMobile) check(await overflow(page) <= 0, `${label}: no horizontal overflow`)
  } finally { await ctx.close() }
}

async function reviewRefused(label, viewport, extra, writes, expected) {
  const { ctx, page, sent } = await open(viewport, extra, { writes, readsRefused: writes === SIGNED_OUT })
  try {
    const section = page.getByRole('region', { name: 'Review drafts' })
    await section.getByRole('checkbox', { name: /Select all eligible drafts/ }).check()
    await section.getByRole('button', { name: 'Review selected (2)' }).click()
    await section.getByRole('button', { name: 'Approve 2' }).click()
    const note = page.locator('main p[role="status"]').filter({ hasText: 'No emails sent.' }).first()
    await note.waitFor({ timeout: 10000 })
    await settled(page)
    await page.evaluate(() => window.scrollTo(0, 0))
    await shot(page, `${label}`)
    check(sent.length === 1, `${label}: the review stopped after the first refusal (tried ${sent.length})`)
    check(await textOf(note) === expected, `${label}: the page says "${expected}" (shown: "${await textOf(note)}")`)
    if (extra.isMobile) check(await overflow(page) <= 0, `${label}: no horizontal overflow`)
  } finally { await ctx.close() }
}

const SAVE_SIGNED_OUT = 'You are signed out, so nothing was saved. Your edits are still here: sign in again in a new tab and, if you use more than one workspace, switch to this one in Settings there. Then press Save. Sign in in a new tab'
const SAVE_VIEW_ONLY = 'Your access to this workspace is view-only, so nothing was saved. Ask a workspace admin to make you an operator.'
const ROW_SIGNED_OUT = 'You are signed out, so nothing was changed or sent. Sign in again, then try again.'
const ROW_VIEW_ONLY = 'Your access to this workspace is view-only, so nothing was changed or sent. Ask a workspace admin to make you an operator.'
const ROW_CHANGED = 'This email has changed. Review its latest status.'
const REVIEW_SIGNED_OUT = 'Approved 0 of 2. No emails sent. Stopped because you are signed out. Sign in again, then review the rest.'
const REVIEW_VIEW_ONLY = 'Approved 0 of 2. No emails sent. Stopped because your access to this workspace is view-only. Ask a workspace admin to make you an operator.'
try {
  for (const [width, viewport, extra] of [
    ['desktop', { width: 1280, height: 900 }, {}],
    ['phone', { width: 389, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 }],
  ]) {
    await saveRefused(`${width}-save-signed-out`, viewport, extra, SIGNED_OUT, SAVE_SIGNED_OUT, true)
    await saveRefused(`${width}-save-view-only`, viewport, extra, VIEW_ONLY, SAVE_VIEW_ONLY, false)
    await rowRefused(`${width}-approve-signed-out`, viewport, extra, SIGNED_OUT, 'Approve', ROW_SIGNED_OUT)
    await rowRefused(`${width}-approve-view-only`, viewport, extra, VIEW_ONLY, 'Approve', ROW_VIEW_ONLY)
    await rowRefused(`${width}-skip-changed`, viewport, extra, [409, { error: 'not_skippable' }], 'Skip', ROW_CHANGED)
    await reviewRefused(`${width}-review-signed-out`, viewport, extra, SIGNED_OUT, REVIEW_SIGNED_OUT)
    await reviewRefused(`${width}-review-view-only`, viewport, extra, VIEW_ONLY, REVIEW_VIEW_ONLY)
  }
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
if (failures.length) { console.log(`draft refusals UI check FAILED: ${failures.length} expectation(s)`); process.exit(1) }
console.log('draft refusals UI check passed: desktop and phone: signed-out and view-only saves, approvals and reviews are named, the edit stays, nothing is retried')
