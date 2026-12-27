// Plays vs Leads (#351): Plays lists the saved, repeating searches; Leads is searching and every run's results.
// NOT part of `npm test`. Run:  cd web && npm run build && node test/ui/plays.ui.mjs   (SHOTS=<dir> saves desktop and
// 390px screenshots). Production build, throwaway database, server under test/helpers/net-fence.ts, EVERY /api/* call
// stubbed in the browser with synthetic rows: no scan, no send. It proves:
//   1. from a held lead run, clicking the sidebar's Plays (phone: inside Menu) lands on /app/plays with the saved-play
//      list (not the latest results) and is the current page there; Leads opens results;
//   2. each saved play (weekly watch or scheduled monitor) shows its audience, signal, schedule, last and next run,
//      status, and links to its last run's leads in Leads;
//   3. Pause / Resume / Delete send only the existing route actions, and Delete asks first (cancel sends nothing);
//   4. no saved plays: an empty state that says how to make one; a list that did not load is never shown as "none";
//   5. the bare Leads page is headed "Leads" (not "Plays") and links back to Plays from its weekly watches; a new
//      search starts from the "New search" link (to the search box on Leads here; to the home page form, /#app, where that
//      site is in front of the app: lib/search-entry.ts), on Plays and in its empty state;
//   6. no horizontal scroll at 390px;
//   8. (#1042) each play says how many new leads it found since this browser last checked, lists them (each opening
//      its run in Leads), "Mark as seen" clears the count across a reload; "Find leads now" shows on live plays only and
//      answers in a sentence (started, or what is missing); a failed read is never shown as "nothing new"; the first
//      play's automatic weekly repeat says so, weekly plays say the email follows a run with new leads (a monitor
//      promises none); after Find leads now the page follows the run with read-only status reads, reloads once it
//      ended, and stops polling;
//   7. "Show runs" lists a play's latest runs, newest first, each opening that run's own leads, and says when older
//      runs exist; a read that fails says so; one hidden before it answers stays hidden; a paused play with none says so.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-plays-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${pathToFileURL(path.join(dir, 'test/helpers/net-fence.ts')).href}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

// Synthetic plays: two weekly watches (one live, one paused for quota) and one daily monitor. Dates at noon UTC.
const T = Date.UTC(2026, 9, 26, 12) / 1000, W = 'a'.repeat(24), W2 = 'e'.repeat(24), M = 'c'.repeat(24), RUN = 'b'.repeat(24)
const WATCHES = [
  { id: W, query: 'Dental practices in Leeds opening a second location', icp: { summary: 'Independent dental practices', who: ['Practice owner'], where: ['Leeds, UK'], signals: ['opening a second location'] }, active: true, next_run_at: T + 7 * 86400, last_run_at: T, paused_reason: null, last_job_id: RUN, last_status: 'done', new_leads: 3, auto: false },
  { id: W2, query: 'Physio clinics in Manchester hiring', icp: { summary: 'Physiotherapy clinics', where: ['Manchester, UK'], signals: ['hiring'] }, active: false, next_run_at: T, last_run_at: T - 7 * 86400, paused_reason: 'quota', last_job_id: null, last_status: null, new_leads: 0 },
]
// Three runs of the first watch, newest first (#351).
const RUNS = [{ job_id: RUN, at: T, status: 'done', leads: 5, new_leads: 3 }, { job_id: 'd'.repeat(24), at: T - 7 * 86400, status: 'done', leads: 4, new_leads: 4 }, { job_id: 'f'.repeat(24), at: T - 14 * 86400, status: 'failed', leads: 0, new_leads: null }]
const HELD = { id: '9'.repeat(24), name: '', company: 'Synthetic Dental Leeds', contact: null, signal: 'Synthetic Dental Leeds opening a second location', source_url: 'https://news.example/synthetic', score: 70, evidence_excerpt: 'Synthetic Dental Leeds is opening a second location', event_date: '2026-10-20', date_status: 'unverified', confidence: 60, review_reason: 'currentness_review', currentness_held: true, company_domain: null, human_confirmed_at: null, human_confirmed_from: null, fit: 4, intent: 3, action: 3, why: 'A Leeds practice opening a second site.', signals: null, icp_match: null, enrichments: [], events: [] }
const MONITORS = [{ id: M, query: 'Accounting firms in Bristol hiring payroll staff', icp: JSON.stringify({ summary: 'Accounting firms', where: ['Bristol, UK'], signals: ['hiring payroll staff'] }), interval_hours: 24, enabled: 1, paused_reason: null, last_run_at: null, next_run_at: T + 86400, last_new_count: null, run_count: 0, last_job_id: null }]

// #1042: the live weekly play's new leads (synthetic), newest run first
const NEW_ITEMS = [
  { job_id: RUN, at: T, company: 'Synthetic Smile Leeds', what: 'Opening a second location in Headingley' },
  { job_id: RUN, at: T, company: 'Synthetic Bright Teeth', what: 'Opening a second location in Roundhay' },
  { job_id: RUN, at: T, company: 'Synthetic Leeds Dental Care', what: 'Opening a second location in Chapel Allerton' },
]
const seenSince = []
// #1042: reads of the play list, and the started run's status answers (running, then done), so the test can check the
// page follows the run it started and reloads once it has ended
const watchReads = { n: 0, atDone: -1 }
const STARTED = '7'.repeat(24)
const statusReads = []

const b = await chromium.launch()
async function open({ width, height, watches = WATCHES, monitors = MONITORS, once = [], fail = null }) {
  const ctx = await b.newContext({ viewport: { width, height }, timezoneId: 'UTC' })
  // the page's clock sits just after the fixtures' latest run, so "next run" times read as upcoming (#1042: an overdue
  // live play says "Due now" instead of a past time)
  await ctx.clock.setFixedTime(new Date((T + 3600) * 1000))
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  const writes = []
  let currentWatches = watches
  let currentMonitors = monitors
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method(); const p = u.pathname
    if (u.origin !== base) return route.abort()
    if (!p.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    // #1042 Find leads now: the live weekly play starts; the monitor answers as an account without its own AI key
    if (m === 'POST' && p === `/api/plays/watch/${W}/run`) { writes.push([m, p, null]); return json({ job_id: '7'.repeat(24), next_run_at: T + 7 * 86400 + 3600 }, 202) }
    if (m === 'POST' && p === `/api/plays/monitor/${M}/run`) { writes.push([m, p, null]); return json({ error: 'no_api_key' }, 400) }
    if (m !== 'GET') {
      const body = req.postData() ? JSON.parse(req.postData()) : null
      writes.push([m, p, body])
      if (p === '/api/watch' && body?.action === 'resume') {
        currentWatches = currentWatches.map(w => w.id === body.id ? { ...w, active: true, paused_reason: null, next_run_at: body.next_run_at } : w)
      }
      if (p === `/api/monitors/${M}` && m === 'PATCH') {
        currentMonitors = currentMonitors.map(item => item.id === M ? { ...item, enabled: body.enabled ? 1 : 0 } : item)
      }
      return json({ ok: true })
    }
    if (p === '/api/watch') return json({ watches: currentWatches, saved_play_interval_s: 604800 })
    if (p === '/api/usage') return json({ plan: 'free', scan_limit: 50, scans_used: 49, has_key: true, scheduled_model: 'subscription', preview_now: T + 3600 })
    // #1042 what's new: the live weekly play found 3 new leads in its last run; nothing after a check at or past it
    const nw = p.match(/^\/api\/plays\/(watch|monitor)\/([0-9a-f]{24})\/new$/)
    if (nw) {
      const since = Number(u.searchParams.get('since') ?? '0'); seenSince.push([nw[2], since])
      if (nw[2] === W && since < T) return json({ since, total: 3, latest_at: T, seen_through: T, truncated: false, items: NEW_ITEMS })
      if (nw[2] === M) return json({ error: 'x' }, 500)
      return json({ since, total: 0, latest_at: null, seen_through: null, truncated: false, items: [] })
    }
    // #1471: the page reads its plays from GET /api/plays (lib/workspace-plays.ts), as that route answers: the repeating
    // plays (their watch and monitor rows) and the searches that ran once
    if (p === '/api/plays') {
      watchReads.n++
      if (fail === 'plays') return json({ error: 'x' }, 503)
      const row = (kind, x) => ({ key: `${kind}-${x.id}`, kind, id: x.id, query: x.query, runs: [], last_job_id: x.last_job_id ?? null, last_run_at: x.last_run_at ?? null, last_status: null })
      return json({ plays: [...currentWatches.map(w => row('watch', w)), ...currentMonitors.map(m => row('monitor', m)), ...once], watches: currentWatches, monitors: currentMonitors, emails: true })
    }
    if (p === '/api/scan/jobs') return json({ jobs: [] })
    if (p === '/api/scan/status' && u.searchParams.get('job_id') === STARTED) { statusReads.push(u.searchParams.get('readonly')); if (statusReads.length === 2) watchReads.atDone = watchReads.n; return json({ status: statusReads.length < 2 ? 'running' : 'done' }) }
    // The held lead run the audit started from (#351): a finished run whose one lead is held for source review.
    if (p === '/api/scan/status' && u.searchParams.get('job_id') === RUN) return json({ status: 'done', lead_count: 1, icp: { industries: [], sizes: [], exclude: [], ...WATCHES[0].icp }, icp_source: 'user', attempts: 1, max_attempts: 3, query: WATCHES[0].query })
    if (p === '/api/leads' && u.searchParams.get('job_id') === RUN) return json({ job_id: RUN, status: 'done', hidden_count: 0, leads: [HELD] })
    if (p === `/api/plays/watch/${W}/runs`) return json({ runs: RUNS, more: true })
    // the paused play's runs answer late, so hiding them first can be checked; then it has none
    if (p === `/api/plays/watch/${W2}/runs`) { await new Promise(r => setTimeout(r, 600)); return json({ runs: [], more: false }) }
    if (p === `/api/plays/monitor/${M}/runs`) return json({ error: 'x' }, 500)
    return json({}, 404)
  })
  const page = await ctx.newPage()
  return { ctx, page, writes }
}
const shot = async (page, name) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`), fullPage: true }) }
const noScroll = async (page, w) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `no horizontal scroll at ${w}px`)

// Run this short check separately from the remaining Plays navigation and sidebar assertions.
async function previewChecks() {
  const { ctx, page, writes } = await open({ width: 390, height: 844, monitors: [{ ...MONITORS[0], enabled: 0 }] })
  try {
    const prompt = (button, accept) => Promise.all([
      page.waitForEvent('dialog').then(async dialog => {
        const message = dialog.message()
        await (accept ? dialog.accept() : dialog.dismiss())
        return message
      }),
      button.click(),
    ]).then(([message]) => message)
    await page.goto(`${base}/app/plays`, { waitUntil: 'domcontentloaded' })
    const watch = page.getByTestId('saved-play').filter({ hasText: WATCHES[1].query })
    const resume = watch.getByTestId('play-toggle')
    assert.match(await prompt(resume, false), /Manchester hiring[\s\S]*2 Nov 2026, 13:02[\s\S]*Dazl subscription[\s\S]*1 of 50 workspace searches left this month/)
    assert.deepEqual(writes, [])
    await prompt(resume, true)
    await watch.getByText('2 Nov 2026, 13:02', { exact: true }).waitFor()
    assert.deepEqual(writes[0], ['POST', '/api/watch', { action: 'resume', id: W2, next_run_at: T + 3600 + 604800 + 120 }])

    const monitor = page.getByTestId('saved-play').filter({ hasText: MONITORS[0].query })
    const monitorResume = monitor.getByTestId('play-toggle')
    assert.match(await prompt(monitorResume, false), /Accounting firms[\s\S]*27 Oct 2026, 12:00[\s\S]*Dazl subscription/)
    assert.equal(writes.length, 1)
    await prompt(monitorResume, true)
    await monitor.getByText('27 Oct 2026, 12:00', { exact: true }).waitFor()
    assert.deepEqual(writes[1], ['PATCH', `/api/monitors/${M}`, { enabled: true }])

    await page.goto(`${base}/app/leads?job_id=${RUN}`, { waitUntil: 'domcontentloaded' })
    await page.getByText('Profile used:', { exact: false }).click()
    const save = page.getByRole('button', { name: 'Watch this weekly' })
    assert.match(await prompt(save, false), /Dental practices[\s\S]*2 Nov 2026, 13:02[\s\S]*Dazl subscription/)
    assert.equal(writes.length, 2)
    const sent = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/watch')
    await prompt(save, true)
    const saved = (await sent).postDataJSON()
    assert.equal(saved.query, WATCHES[0].query)
    assert.equal(saved.next_run_at, T + 3600 + 604800 + 120)
    const writesBeforeStall = writes.length
    await page.route('**/api/watch', async route => {
      if (route.request().method() !== 'GET') await route.fallback()
      // Leave the reads pending until the browser cancels them.
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByText('Profile used:', { exact: false }).click()
    await save.click()
    await page.getByText('Could not check the next run or search allowance. Try again.').waitFor({ timeout: 15_000 })
    assert.ok(await save.isEnabled())
    assert.equal(writes.length, writesBeforeStall)
    console.log('PASS #2345: watch and monitor resume, save from Leads, cancellation, and recovery after a stalled watch read')
  } finally { await ctx.close() }
}

try {
  if (process.argv.includes('--preview-only')) await previewChecks()
  else {
  for (const [width, height, tag] of [[1440, 900, 'desktop'], [390, 844, 'mobile']]) {
    const { ctx, page, writes } = await open({ width, height })
    // 1. From a lead run, the sidebar's Plays opens the plays page (desktop: the sidebar; phone: the same link in the menu).
    await page.goto(`${base}/app/leads?job_id=${RUN}`, { waitUntil: 'domcontentloaded' })
    const nav = page.locator('nav[aria-label=Main]').getByRole('link', { name: 'Plays', includeHidden: true })
    await nav.waitFor({ state: 'attached', timeout: 15000 })
    assert.equal(await nav.getAttribute('href'), '/app/plays')
    assert.equal(await page.locator('nav[aria-label=Main]').getByRole('link', { name: 'Leads', includeHidden: true }).getAttribute('href'), '/app/leads?latest=1', 'Leads opens results')
    // The audit's exact steps: the held run is on screen (heading "Leads", its held lead), then a real click on Plays.
    await page.getByText('Synthetic Dental Leeds', { exact: true }).first().waitFor({ timeout: 15000 })
    assert.equal(await page.locator('h1').last().textContent(), 'Leads')
    await shot(page, `held-run-${tag}`)
    if (width <= 800) await page.locator('label[for=navtoggle]').click() // phone: the same link, inside Menu
    await page.locator('nav[aria-label=Main]').getByRole('link', { name: 'Plays' }).click()
    await page.waitForURL(u => u.pathname === '/app/plays', { timeout: 15000 })
    await page.getByTestId('saved-play').first().waitFor({ timeout: 10000 })
    assert.equal(new URL(page.url()).search, '', 'Plays is the play list itself, not a results deep link')
    // Next keeps the page just left mounted but hidden, so only what is visible counts.
    assert.deepEqual(await page.locator('h1:visible').allTextContents(), ['Plays'])
    assert.equal(await page.getByText('Synthetic Dental Leeds').filter({ visible: true }).count(), 0, "the run's leads are not shown as Plays")
    if (width > 800) assert.equal(await page.locator('aside').getByRole('link', { name: 'Plays' }).getAttribute('aria-current'), 'page')
    const cards = page.getByTestId('saved-play')
    await cards.first().waitFor({ timeout: 10000 })
    assert.equal(await cards.count(), 3)
    // 2. Audience, signal, schedule, last and next run, status.
    const row = async i => Object.fromEntries(await Promise.all(['audience', 'signal', 'schedule', 'last-run', 'next-run', 'status', 'sentence'].map(async k => [k, (await cards.nth(i).getByTestId(`play-${k}`).innerText()).replace(/\n+/g, ': ')])))
    assert.deepEqual(await row(0), { audience: 'AUDIENCE: Independent dental practices · Leeds, UK', signal: 'SIGNAL: opening a second location', schedule: 'SCHEDULE: Weekly', 'last-run': 'LAST RUN: 26 Oct 2026, 12:00, 3 new', 'next-run': 'NEXT RUN: 2 Nov 2026, 12:00', status: 'Live', sentence: 'Dental practices in Leeds opening a second location' })
    assert.deepEqual(await row(1), { audience: 'AUDIENCE: Physiotherapy clinics · Manchester, UK', signal: 'SIGNAL: hiring', schedule: 'SCHEDULE: Weekly', 'last-run': 'LAST RUN: 19 Oct 2026, 12:00', 'next-run': 'NEXT RUN: Paused: resume to schedule it', status: "Paused: this month's scans are used up", sentence: 'Physio clinics in Manchester hiring' })
    assert.deepEqual(await row(2), { audience: 'AUDIENCE: Accounting firms · Bristol, UK', signal: 'SIGNAL: hiring payroll staff', schedule: 'SCHEDULE: Daily', 'last-run': 'LAST RUN: Not run yet', 'next-run': 'NEXT RUN: 27 Oct 2026, 12:00', status: 'Live', sentence: 'Accounting firms in Bristol hiring payroll staff' })
    assert.equal(await cards.nth(0).getByTestId('play-results').getAttribute('href'), `/app/leads?job_id=${RUN}`, "results are in Leads")
    assert.equal(await cards.nth(1).getByTestId('play-results').count(), 0, 'no run to link: no link')
    assert.deepEqual(await cards.evaluateAll(cs => cs.map(c => c.querySelector('[data-testid=play-toggle]').textContent)), ['Pause', 'Resume', 'Pause'])
    assert.equal(await page.getByTestId('new-play').getAttribute('href'), '/app/leads#new-search', 'New search goes to the search box on Leads (no home page site in front of this server)')
    await noScroll(page, width)
    for (const c of await cards.all()) assert.ok((await c.getByTestId('play-name').boundingBox()).width >= Math.min(240, width - 100), `the play name keeps its width at ${width}px (a long status wraps below)`)
    await shot(page, `plays-${tag}`)
    // 8. #1042: new leads since this browser last checked, the list of them, Mark as seen; Find leads now on live plays only.
    // The first play repeats by itself (and says so); every weekly play says the email follows each run with new leads.
    assert.match(await cards.nth(0).getByTestId('play-note').innerText(), /^dazl set your first play to repeat every week\. Pause it any time\. After each run that finds new leads you get an email listing them\./)
    assert.match(await cards.nth(1).getByTestId('play-note').innerText(), /^After each run that finds new leads you get an email/)
    assert.equal(await cards.nth(2).getByTestId('play-note').count(), 0, 'a monitor sends no email: no promise')
    assert.equal(await cards.nth(0).getByTestId('play-new-count').innerText(), '3 new leads so far')
    await cards.nth(1).getByTestId('play-new-none').waitFor()
    assert.equal(await cards.nth(1).getByTestId('play-new-none').innerText(), 'No new leads yet')
    assert.equal(await cards.nth(2).getByTestId('play-new-failed').innerText(), 'Could not check this play for new leads. Refresh to retry.', 'a failed read is never "nothing new"')
    assert.deepEqual(await cards.evaluateAll(cs => cs.map(c => !!c.querySelector('[data-testid=play-run-now]'))), [true, false, true], 'a paused play has no Find leads now')
    await cards.nth(0).getByTestId('play-new-toggle').click()
    const fresh = cards.nth(0).getByTestId('play-new-item'); await fresh.first().waitFor()
    assert.deepEqual(await fresh.allInnerTexts().then(t => t.map(x => x.replace(/\s+/g, ' ').trim())), NEW_ITEMS.map(i => `new ${i.company} · ${i.what} · 26 Oct 2026 Open in Leads`))
    assert.deepEqual(await cards.nth(0).getByTestId('play-new-link').evaluateAll(as => as.map(a => a.getAttribute('href'))), NEW_ITEMS.map(() => `/app/leads?job_id=${RUN}`))
    await cards.nth(0).getByTestId('play-run-now').click()
    await cards.nth(0).getByTestId('play-run-now-result').waitFor()
    assert.equal(await cards.nth(0).getByTestId('play-run-now-result').innerText(), 'Started. The new leads show here when this run finishes. Its next scheduled run moved to 2 Nov 2026, 13:00.')
    // the page follows the started run (read-only status reads) and reloads the plays once it has ended
    watchReads.atDone = -1
    for (let i = 0; i < 60 && !(statusReads.length >= 2 && watchReads.n > watchReads.atDone); i++) await page.waitForTimeout(500)
    assert.ok(statusReads.length >= 2 && statusReads.every(r => r === '1'), `followed with read-only status reads: ${JSON.stringify(statusReads)}`)
    assert.ok(watchReads.atDone >= 0 && watchReads.n > watchReads.atDone, 'reloaded after the run ended')
    const settled = statusReads.length; await page.waitForTimeout(6000)
    assert.equal(statusReads.length, settled, 'stops polling once the run has ended')
    statusReads.length = 0
    await cards.nth(2).getByTestId('play-run-now').click()
    await cards.nth(2).getByTestId('play-run-now-result').waitFor()
    assert.equal((await cards.nth(2).getByTestId('play-run-now-result').innerText()).trim(), 'Running a play on demand uses your own AI key. Add one in Settings, or run a one-off search in Leads. Open Settings')
    assert.equal(await cards.nth(2).getByTestId('play-run-now-result').getByRole('link').getAttribute('href'), '/app/settings')
    await noScroll(page, width)
    await shot(page, `1042-plays-new-and-run-${tag}`)
    if (process.env.SHOTS) await cards.nth(0).screenshot({ path: path.join(process.env.SHOTS, `1042-whats-new-${tag}.png`) })
    // Mark as seen stores the newest run shown; the count is gone and stays gone after a reload (this browser)
    await cards.nth(0).getByTestId('play-new-seen').click()
    await cards.nth(0).getByTestId('play-new-none').waitFor()
    assert.equal(await cards.nth(0).getByTestId('play-new-none').innerText(), 'Nothing new since you last checked')
    assert.equal(await cards.nth(0).getByTestId('play-new-count').count(), 0)
    assert.equal(await page.evaluate(k => localStorage.getItem(k), `dazl:play-seen:watch:${W}`), String(T))
    await page.reload({ waitUntil: 'domcontentloaded' }); await cards.first().waitFor({ timeout: 10000 })
    await cards.nth(0).getByTestId('play-new-none').waitFor()
    assert.ok(seenSince.some(([id, s]) => id === W && s === T), 'the read after a reload asks only for what came after the marked run')
    await page.evaluate(k => localStorage.removeItem(k), `dazl:play-seen:watch:${W}`)
    await page.reload({ waitUntil: 'domcontentloaded' }); await cards.first().waitFor({ timeout: 10000 })
    // 7. A play's latest runs, each opening its own leads (#351).
    await cards.nth(0).getByTestId('play-runs-toggle').click()
    const runs = cards.nth(0).getByTestId('play-run'); await runs.first().waitFor()
    assert.deepEqual(await runs.allInnerTexts().then(t => t.map(x => x.replace(/\s+/g, ' ').trim())), ['26 Oct 2026 · Finished · 5 leads, 3 new Open these leads', '19 Oct 2026 · Finished · 4 leads, 4 new Open these leads', '12 Oct 2026 · Failed · 0 leads Open these leads'])
    assert.equal(await cards.nth(0).getByTestId('play-runs-more').innerText(), 'Showing the latest 3 runs.', 'says older runs exist')
    assert.deepEqual(await cards.nth(0).getByTestId('play-run-link').evaluateAll(as => as.map(a => a.getAttribute('href'))), RUNS.map(r => `/app/leads?job_id=${r.job_id}`))
    await cards.nth(2).getByTestId('play-runs-toggle').click()
    await cards.nth(2).getByTestId('play-runs-failed').waitFor()
    await noScroll(page, width)
    if (process.env.SHOTS) await cards.nth(0).screenshot({ path: path.join(process.env.SHOTS, `351-play-runs-${tag}.png`) })
    await cards.nth(0).getByTestId('play-runs-toggle').click(); await cards.nth(2).getByTestId('play-runs-toggle').click()
    // Hidden before its runs arrive: the late answer does not open it again. Opened and answered: a paused play says so.
    const paused = cards.nth(1)
    await paused.getByTestId('play-runs-toggle').click(); await paused.getByTestId('play-runs-toggle').click()
    await page.waitForTimeout(900)
    assert.equal(await paused.getByTestId('play-runs-toggle').innerText(), 'Show runs', 'stays hidden after the late answer')
    assert.equal(await paused.getByTestId('play-runs-empty').count(), 0)
    await paused.getByTestId('play-runs-toggle').click()
    assert.equal(await paused.getByTestId('play-runs-empty').innerText(), 'No runs yet. It is paused: resume it to run.')
    await paused.getByTestId('play-runs-toggle').click()
    // 3. Only the existing actions; Delete asks first.
    if (tag === 'desktop') {
      await cards.nth(0).getByTestId('play-toggle').click()
      const nextRun = T + 3600 + 7 * 86400 + 120
      let preview = ''
      const cancelled = new Promise(resolve => page.once('dialog', async dialog => {
        preview = dialog.message()
        await dialog.dismiss()
        resolve()
      }))
      await cards.nth(1).getByTestId('play-toggle').click()
      await cancelled
      assert.match(preview, /Physio clinics in Manchester hiring/)
      assert.match(preview, /2 Nov 2026, 13:02/)
      assert.match(preview, /1 of 50 workspace searches left this month/)
      assert.ok(!writes.some(([, , body]) => body?.action === 'resume'), 'cancelled preview writes nothing')
      page.once('dialog', dialog => dialog.accept())
      await cards.nth(1).getByTestId('play-toggle').click()
      await cards.nth(1).getByText('2 Nov 2026, 13:02', { exact: true }).waitFor()
      await cards.nth(2).getByTestId('play-toggle').click()
      page.once('dialog', d => d.dismiss()); await cards.nth(0).getByTestId('play-delete').click()
      page.once('dialog', d => d.accept()); await cards.nth(2).getByTestId('play-delete').click()
      await page.waitForTimeout(500)
      assert.deepEqual(writes, [
        ['POST', `/api/plays/watch/${W}/run`, null], ['POST', `/api/plays/monitor/${M}/run`, null], // #1042 Find leads now (above)
        ['POST', '/api/watch', { action: 'pause', id: W }], ['POST', '/api/watch', { action: 'resume', id: W2, next_run_at: nextRun }],
        ['PATCH', `/api/monitors/${M}`, { enabled: false }], ['DELETE', `/api/monitors/${M}`, null],
      ], 'pause/resume/delete only, through the existing routes; a cancelled delete sends nothing')
      // 5. The bare Leads page is "Leads" and links back to Plays from its weekly watches.
      await page.goto(`${base}/app/leads`, { waitUntil: 'networkidle' })
      assert.equal(await page.locator('h1').last().textContent(), 'Leads')
      assert.equal(await page.getByTestId('manage-plays').getAttribute('href'), '/app/plays')
      assert.equal(await page.locator('aside').getByRole('link', { name: 'Leads' }).getAttribute('aria-current'), 'page')
    }
    await ctx.close()
  }
  // 4. Empty, and a list that did not load.
  for (const [width, height, tag] of [[1440, 900, 'desktop'], [390, 844, 'mobile']]) {
    const { ctx, page, writes } = await open({ width, height, watches: [], monitors: [] })
    await page.goto(`${base}/app/plays`, { waitUntil: 'networkidle' })
    await page.getByTestId('plays-empty').waitFor({ timeout: 10000 })
    assert.match(await page.getByTestId('plays-empty').innerText(), /No plays yet[\s\S]*start it again from Leads/)
    assert.equal(await page.getByTestId('plays-empty').getByTestId('start-play').getAttribute('href'), '/app/leads#new-search', 'the empty state starts a search at the search box on Leads')
    await noScroll(page, width); await shot(page, `plays-empty-${tag}`)
    assert.deepEqual(writes, [])
    await ctx.close()
  }
  const { ctx, page } = await open({ width: 1440, height: 900, fail: 'plays' })
  await page.goto(`${base}/app/plays`, { waitUntil: 'networkidle' })
  await page.getByTestId('plays-unavailable').waitFor({ timeout: 10000 })
  assert.equal(await page.getByTestId('plays-unavailable').textContent(), 'Could not load your plays. Refresh to retry.')
  assert.equal(await page.getByTestId('plays-empty').count(), 0, 'an unread list is never "no plays"')
  await ctx.close()
  // #1471: a search that ran once (no watch, no monitor) is a play here, as on Home: never "No plays yet"
  for (const [width, height, tag] of [[1440, 900, 'desktop'], [390, 844, 'mobile']]) {
    const J = '8'.repeat(24)
    const { ctx: c1, page: p1, writes: w1 } = await open({ width, height, watches: [], monitors: [], once: [{ key: `once-${J}`, kind: 'once', id: J, query: 'Companies hiring sales development reps in the last 30 days', runs: [J], last_job_id: J, last_run_at: T, last_status: 'done' }] })
    await p1.goto(`${base}/app/plays`, { waitUntil: 'networkidle' })
    await p1.getByTestId('saved-play').first().waitFor({ timeout: 10000 })
    assert.equal(await p1.getByTestId('plays-empty').count(), 0)
    const card = p1.getByTestId('saved-play')
    assert.equal(await card.count(), 1); assert.equal(await card.getAttribute('data-kind'), 'once')
    assert.equal(await card.getByTestId('play-status').textContent(), 'Ran once')
    assert.equal(await card.getByTestId('play-results').getAttribute('href'), `/app/leads?job_id=${J}`)
    assert.equal(await card.getByTestId('play-campaign').getAttribute('href'), `/app/campaigns/${J}`)
    await noScroll(p1, width); await shot(p1, `plays-once-${tag}`)
    assert.deepEqual(w1, [])
    await c1.close()
  }
  console.log('plays UI check passed: sidebar Plays -> saved plays (audience, signal, schedule, last/next run, status, results link), Leads -> results, pause/resume/delete via existing routes with a confirm, empty + unreadable states, every run of a play opening its own leads (#351), no overflow at 390px')
  }
} finally {
  await b.close(); srv.kill(); await new Promise(r => setTimeout(r, 500)); try { rmSync(tmp, { recursive: true, force: true }) } catch { /* Windows: the server may still hold the db file */ }
}
