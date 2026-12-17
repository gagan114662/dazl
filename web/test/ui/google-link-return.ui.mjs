// #1095: coming back from "Link Google" (/api/auth/callback/google -> the page that asked, ?google=<result>) never
// dead-ends. NOT part of `npm test`. Run:  cd web && npm run build && node test/ui/google-link-return.ui.mjs
// (SHOTS=<dir> saves 1280 and 390 screenshots). Production build, throwaway database, no outside network:
// every non-app request aborted and every /api/* call stubbed in the browser (no Google, no scan). Searches are typed on
// the home page's form (GetFoolish/dazl-qa#6), so the app has no onboarding steps or search box to return to: the app
// page that shows the result is Leads. For every result (linked, already, and each failure incl. failed) it asserts:
//   the note says how it went (and promises no search to run: there is no box here); after a failure the refusal is
//   back with its way forward (Link Google back to this page, or the password first); ?google= is read once and removed;
//   the note goes on Dismiss and on history movement; a result sent in the one-return cookie reads the same way, once.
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-linkreturn-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','pat@example.test','x','y',NULL)").run() // a new password account, unconfirmed
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', DAZL_MASTER_KEY: randomBytes(32).toString('base64'), PUBLIC_BASE_URL: base }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const JOB = 'c'.repeat(24)
const PROFILE = { business_name: 'Ledgerline', sells: 'Bookkeeping for founders', website: 'ledgerline.example', buyer: { summary: 'Founders of small SaaS companies', who: ['Founder'], industries: ['Software'], sizes: [], where: ['United States'], signals: ['hiring a controller'], exclude: [] }, new_play_offer: null }
// what each result must say (lib/google-link.ts googleLinkResultCopy)
const RESULTS = [
  ['linked', true, /Google sign-in is added to this account\./],
  ['already', true, /Google sign-in was already added\./],
  ['failed', false, /Google sign-in was not added \(cancelled or failed\)/],
  ['google_unverified', false, /Google has not verified that email address/],
  ['mismatch', false, /uses a different email/],
  ['taken', false, /already signs in to another dazl account/],
  ['reauth_required', false, /Confirm it is you first: enter your password/],
  ['signed_out', false, /Sign in first, then add Google sign-in/],
  ['unverified', false, /Confirm your email first/], // no longer returned; an old ?google= in a bookmark still reads
]
const b = await chromium.launch()
async function open(width, url, linkCookie = null) {
  const fresh = !/google=reauth_required/.test(url) // the server said the session is stale: so does /api/auth/reauth
  const ctx = await b.newContext({ viewport: { width, height: 900 } })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  // #1319: the callback now sends the result in this short-lived /app cookie, not in the address
  if (linkCookie) await ctx.addCookies([{ name: 'dazl_google_link', value: linkCookie, domain: '127.0.0.1', path: '/app' }])
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const p = u.pathname
    if (u.origin !== base) return route.abort()
    if (!p.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (p === '/api/usage') return json({ plan: 'free', scans_used: 0, scan_limit: 10, has_key: false, trial: { funded: true, remaining: 3, cap: 3, blocked: null } })
    if (p === '/api/settings/profile') return json(PROFILE)
    if (p === '/api/settings/advanced') return json({ available: true, platforms: [] })
    if (p === '/api/scan/jobs') return json({ jobs: [] })
    if (p === '/api/scan/latest') return json({ query: 'an OLDER search from the last job', icp: null })
    if (p === '/api/scan/status') return json({ status: 'done', query: 'an OLDER search from the open job', lead_count: 0, attempts: 1, max_attempts: 3 })
    if (p === '/api/leads') return json({ job_id: JOB, status: 'done', hidden_count: 0, leads: [] })
    if (p === '/api/scan' && req.method() === 'POST') return json({ error: 'fenced: no scan starts in this check' }, 418)
    if (p === '/api/auth/email') return json({ email: 'pat@example.test', verified: false, google: false })
    if (p === '/api/auth/reauth') return json({ fresh, method: 'password' })
    return json({}, 404)
  })
  const page = await ctx.newPage()
  await page.goto(base + url, { waitUntil: 'networkidle' })
  return { ctx, page }
}
// After a failure the page offers the way forward at once (never "try again" with nothing to press): Link Google back to
// this page, or the password first when the session is stale. After a success there is no refusal.
async function wayForward(page, ok, result, label) {
  const notice = page.getByTestId('trial-refusal-notice')
  if (ok) { assert.equal(await notice.count(), 0, `${label}: no refusal after a success`); return }
  await notice.waitFor({ timeout: 8000 })
  if (result === 'reauth_required') assert.equal(await notice.getByLabel('Your password').count(), 1, `${label}: the password field`)
  else {
    const href = await notice.getByRole('link', { name: 'Link Google' }).getAttribute('href')
    assert.match(href ?? '', /^\/api\/auth\/google\?link=1&next=%2Fapp/, `${label}: Link Google back to this page`)
  }
}
const noOverflow = async (page, label) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${label}: no horizontal scroll`)
let checks = 0; const failures = []
async function check(label, fn) { try { await fn(); checks++ } catch (e) { failures.push(`${label}: ${e.message.split('\n')[0]}`) } }
try {
  for (const width of [1280, 390]) {
    for (const [result, ok, copy] of RESULTS) {
      await check(`/app/leads ${result} @${width}`, async () => {
        const o = await open(width, `/app/leads?google=${result}`)
        const label = `/app/leads ${result} @${width}`
        try {
        await o.page.getByTestId('google-link-note').waitFor({ timeout: 8000 })
        assert.match(await o.page.getByTestId('google-link-note').innerText(), copy, `${label}: the note`)
        assert.doesNotMatch(await o.page.getByTestId('google-link-note').innerText(), /Your search is ready/, `${label}: no search of this page's is promised`)
        const inView = await o.page.getByTestId('google-link-note').evaluate(e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight })
        assert.equal(inView, true, `${label}: the note is on screen`)
        await wayForward(o.page, ok, result, label)
        assert.equal(await o.page.locator('#play').count(), 0, `${label}: the removed search form is not on Leads`)
        assert.equal(await o.page.getByTestId('new-search-box').getByTestId('app-search-start').count(), 1, `${label}: a search starts at the search box (no home page site in front of this server)`)
        assert.equal(new URL(o.page.url()).searchParams.get('google'), null, `${label}: ?google= read once and removed`)
        await noOverflow(o.page, label)
        if (process.env.SHOTS) await o.page.screenshot({ path: path.join(process.env.SHOTS, `leads-${result}-${width}.png`), fullPage: true })
        } finally { await o.ctx.close() }
      })
    }
    // #1325 F1 (Hermes review, AC-5): the one-return note lives for one return. It goes away on history movement
    // (popstate) and on Dismiss.
    const gone = async (page, label) => { await page.waitForTimeout(150); assert.equal(await page.getByTestId('google-link-note').count(), 0, label) }
    const popstate = page => page.evaluate(() => { history.pushState(null, '', location.pathname + '#moved'); window.dispatchEvent(new PopStateEvent('popstate')) })
    for (const how of ['popstate', 'Dismiss']) {
      await check(`/app/leads note cleared by ${how} @${width}`, async () => {
        const { ctx, page } = await open(width, '/app/leads?google=taken')
        const label = `/app/leads note cleared by ${how} @${width}`
        try {
          await page.getByTestId('google-link-note').waitFor({ timeout: 8000 })
          if (how === 'popstate') await popstate(page)
          else {
            assert.equal(await page.getByTestId('google-link-note-dismiss').count(), 1, `${label}: one Dismiss button`)
            await page.getByTestId('google-link-note-dismiss').click()
          }
          await gone(page, `${label}: the note is gone`)
        } finally { await ctx.close() }
      })
    }
    // Leads with an older job open (?job_id=): the note and the way forward still show
    await check(`/app/leads?job_id failed @${width}`, async () => {
      const o = await open(width, `/app/leads?job_id=${JOB}&google=failed`)
      try {
        await o.page.getByTestId('google-link-note').waitFor({ timeout: 8000 })
        await wayForward(o.page, false, 'failed', `job_id @${width}`)
      } finally { await o.ctx.close() }
    })
    // #1319 item 3: Google account taken. The callback returns to the page the person started on with the result in a
    // cookie: the note shows, 'taken' is never in the address, and the result is read once (a reload shows no note).
    await check(`/app/leads taken via cookie @${width}`, async () => {
      const url = '/app/leads'
      const { ctx, page } = await open(width, url, 'taken')
      const label = `/app/leads taken via cookie @${width}`
      try {
        await page.getByTestId('google-link-note').waitFor({ timeout: 8000 })
        assert.match(await page.getByTestId('google-link-note').innerText(), /already signs in to another dazl account/, `${label}: the plain message`)
        await wayForward(page, false, 'taken', label)
        assert.equal(new URL(page.url()).pathname, url, `${label}: still where it started`)
        assert.doesNotMatch(page.url(), /taken|google=/, `${label}: nothing about the result in the address`)
        assert.equal((await ctx.cookies(base + url)).some(c => c.name === 'dazl_google_link'), false, `${label}: read once`)
        await page.reload({ waitUntil: 'networkidle' }); await page.waitForTimeout(300)
        assert.equal(await page.getByTestId('google-link-note').count(), 0, `${label}: no note after a reload`)
        if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `taken-cookie-app-leads-${width}.png`), fullPage: true })
      } finally { await ctx.close() }
    })
  }
  if (failures.length) { console.error(`FAIL google-link-return: ${failures.length} of ${checks + failures.length} page checks\n  ${failures.join('\n  ')}`); process.exitCode = 1 }
  else console.log(`OK google-link-return: ${checks} page checks (results on /app/leads x {1280, 390})`)
} catch (e) { console.error('FAIL', e.message); process.exitCode = 1 }
finally { await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true }) }
