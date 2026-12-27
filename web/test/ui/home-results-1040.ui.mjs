// #1040 rendered check: Home's "Last 30 days" on the REAL production build and CSS, with a session and every /api/* call
// answered from a stub. It proves, at 1280 and 390 px: the four tiles show the counts and link to Leads / Outreach / Inbox;
// latest leads and replies remain accessible, including filtered lists of held leads. The scope line claims no per-company
// count, and a limited ready read's lead-row count says it repeats companies. Empty workspaces show the search
// form alone, never a row of zeros. Failed reads are explicit. No
// horizontal scroll. NOT part of `npm test`. Run:  cd web && npm run build && node test/ui/home-results-1040.ui.mjs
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-homeresults-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
// a port nothing else is listening on (a random one can land on a server an earlier CI step is still shutting down)
const { createServer } = await import('node:net')
const free = p => new Promise(ok => { const t = createServer().once('error', () => ok(false)).once('listening', () => t.close(() => ok(true))); t.listen(p, '127.0.0.1') })
let port = pickUiPort(); for (let i = 0; i < 50 && !(await free(port)); i++) port = pickUiPort()
const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
// wait until OUR server answers (and has not exited); fail with the reason instead of a refused page load
let up = false
for (let i = 0; i < 300 && srv.exitCode === null; i++) { try { await fetch(base + '/sign-in'); up = srv.exitCode === null; if (up) break } catch { /* not up yet */ } await new Promise(r => setTimeout(r, 200)) }
if (!up) { srv.kill(); rmSync(tmp, { recursive: true, force: true }); throw new Error(`the production server on ${base} did not come up (exit code ${srv.exitCode})`) }


const NOW = Math.floor(Date.now() / 1000)
const FULL = { window_days: 30, since: NOW - 30 * 86400, reply_reading: true, tiles: { leads: 4, contacted: 4, replied: 2, interested: 1 },
  companies: 4, unnamed_leads: 0,
  by_signal: [{ signal: 'hiring', leads: 2, contacted: 2, replied: 1, interested: 1 }, { signal: 'raised_funding', leads: 1, contacted: 2, replied: 1, interested: 0 }, { signal: 'unknown', leads: 1, contacted: 0, replied: 0, interested: 0 }],
  latest_leads: [{ id: 'l1', company: 'Bright Smile Dental', signal: 'hiring', job_id: 'a'.repeat(24), created_at: NOW - 86400 }],
  latest_replies: [{ thread_id: 't1', company: 'Lakeview Dental Group', classification: 'positive', received_at: NOW - 3600 }] }
const ZERO = { window_days: 30, since: NOW - 30 * 86400, reply_reading: true, tiles: { leads: 0, contacted: 0, replied: 0, interested: 0 }, by_signal: [], latest_leads: [], latest_replies: [] }
// reply reading off (the API's null): unknown, never 0
const OFF = { ...FULL, reply_reading: false, tiles: { ...FULL.tiles, replied: null, interested: null }, by_signal: FULL.by_signal.map(s => ({ ...s, replied: s.contacted > 0 ? null : 0, interested: s.contacted > 0 ? null : 0 })) }
const b = await chromium.launch(process.env.PW_CHROME ? { executablePath: process.env.PW_CHROME } : {})
const out = []
// what GET /api/home/ready answers: the counts, and the companies behind them (one row each on /app/leads/checked)
const JA = 'a'.repeat(24), JB = 'b'.repeat(24), JC = 'c'.repeat(24)
const co = (n, job, reason) => Array.from({ length: n }, (_, i) => ({ lead_id: `${reason || 'ready'}-${job.slice(0, 2)}-${i}`, company: `${reason ? 'Held' : 'Ready'} Co ${job.slice(0, 1)}${i}`, job_id: job, ready: !reason, reason }))
const mk = (o) => ({ window_days: 30, capped: false, ...o, judged: o.companies.length, ready: o.companies.filter(c => c.ready).length, leads_checked: o.leads_checked ?? o.companies.length, leads_in_window: o.leads_in_window ?? o.companies.length })
const READY = mk({ scans_checked: 3, scans_in_window: 3, scans: [{ job_id: JA, ready: 3 }],
  held: [{ reason: 'needs your review', count: 12, job_id: null, scans: 2 }, { reason: 'a required check has not passed', count: 9, job_id: JB, scans: 1 }, { reason: 'no verified date', count: 1, job_id: JB, scans: 1 }],
  companies: [...co(3, JA, ''), ...co(7, JA, 'needs your review'), ...co(5, JC, 'needs your review'), ...co(9, JB, 'a required check has not passed'), ...co(1, JB, 'no verified date')] })
async function open(width, results, ready = READY, jobs = 'ok') {
  const ctx = await b.newContext({ viewport: { width, height: 900 } })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  const writes = [], inboxUrls = []
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const p = u.pathname
    if (u.origin !== base) return route.abort()
    if (!p.startsWith('/api/')) return route.continue()
    if (req.method() !== 'GET') writes.push(p)
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (p === '/api/home/results') return results === 'fail' ? json({ error: 'unavailable' }, 503) : json(results)
    if (p === '/api/home/ready') return ready === 'fail' ? json({ error: 'unavailable' }, 503) : json(ready)
    if (p === '/api/scan/jobs') return jobs === 'fail' ? json({ error: 'unavailable' }, 503) : json({ jobs: [] })
    // a workspace that has its business details (a brand-new one sees the onboarding wizard, not Home's results)
    if (p === '/api/settings/profile') return json({ workspace_id: 'smoke-user', business_name: 'Bright Smile', sells: 'Online booking for dental practices', website: 'https://brightsmile.example', buyer: { summary: 'Independent dental practices', who: ['Practice owner'], industries: [], sizes: [], where: ['Ohio'], signals: ['opened a new location'], exclude: [] }, new_play_offer: null })
    // the workspace HAS a thread (an older reply); Home's filters (?sent_since, ?class) match nothing
    if (p === '/api/outreach/inbox') { inboxUrls.push(u.search); const filtered = /sent_since=|class=/.test(u.search)
      const thread = { thread_id: 't-old', gmail_id: 'g-old', lead_id: null, job_id: null, from_email: 'pat@older.example', excerpt: 'Thanks, not now.', classification: 'other', received_at: NOW - 50 * 86400, replies: 1, company: 'Older Co', lead_name: null, followups_sent: null, stopped: null, unread: false, needs_owner: false }
      return json({ available: true, booking_url: null, threads: filtered ? [] : [thread], counts: { threads: filtered ? 0 : 1, needs_owner: 0, unread: 0, unread_needs_owner: 0 }, next_cursor: null, read_granted: true, consent_accepted: true, account: 'dana@brightsmile.example' }) }
    return json({}, 404)
  })
  const page = await ctx.newPage()
  await page.goto(base + '/app', { waitUntil: 'networkidle' })
  return { ctx, page, writes, inboxUrls }
}
try {
  for (const width of [1280, 390]) {
    const { ctx, page, writes, inboxUrls } = await open(width, FULL)
    await page.evaluate(() => document.fonts.ready)
    const home = page.getByRole('region', { name: 'Who do you want to reach?' })
    const query = home.getByRole('textbox', { name: 'Who do you want to reach?' })
    assert.equal(await query.count(), 1)
    assert.equal(await query.getAttribute('placeholder'), 'Try “Independent dental practices”')
    assert.equal(await query.inputValue(), '', 'an example is never a submitted search')
    assert.ok(await home.getByRole('link', {name:/Edit what you sell/}).isVisible())
    assert.ok(await home.getByRole('button', { name: 'Start search' }).isEnabled())
    assert.ok(await home.getByRole('heading').evaluate(h => parseFloat(getComputedStyle(h).fontSize) >= 34))
    assert.ok(await query.evaluate(e => parseFloat(getComputedStyle(e).fontSize) >= 16))
    assert.ok(await home.evaluate(e => e.scrollWidth <= e.clientWidth), 'search fits without clipping')
    assert.equal(await page.getByTestId('tile-ready').evaluate(el => getComputedStyle(el).flexDirection), 'column', 'the metric value and label cannot run together')
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `dashboard-${width}.png`) })
    const sec = page.getByTestId('home-results'); await sec.waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('results-scope').textContent(), 'These numbers cover every search in the last 30 days. Open a search for its own totals.', 'the scope line claims no unit that a lead-row count would break')
    const signals = page.getByTestId('results-by-signal')
    assert.match(await signals.locator('.home-count').textContent(), /In the Leads column, a company found more than once counts each time\. Contacted counts sent emails\. Replied and Interested count conversations\./)
    assert.deepEqual(await signals.locator('tbody tr').allTextContents(), ['Hiring2211', 'Raised funding1210', 'No signal type1000'])
    assert.equal(await signals.evaluate(el => {
      const box = el.getBoundingClientRect()
      return [...el.querySelectorAll('th, td')].every(cell => {
        const rect = cell.getBoundingClientRect()
        return rect.left >= box.left && rect.right <= box.right
      })
    }), true, `${width}: signal table cells stay in view`)
    const tile = async id => (await page.getByTestId(`tile-${id}`).textContent()).replace(/\s+/g, ' ').trim()
    await page.waitForFunction(() => !/\.\.\./.test(document.querySelector('[data-testid=tile-ready]')?.textContent ?? '...'), null, { timeout: 20000 })
    assert.equal(await tile('ready'), '3Ready leads', 'the Leads page\'s ready count (acceptance 1)'); assert.match(await page.getByTestId('new-leads').textContent(), /^\(25 new companies\)$/, 'the count beside Latest leads is the companies the ready read judged (ready + not ready), not lead rows'); assert.equal(await tile('contacted'), '4Contacted'); assert.equal(await tile('replied'), '2Replied'); assert.equal(await tile('interested'), '1Interested')
    assert.equal(await page.getByTestId('tile-replied').getAttribute('href'), `/app/inbox?status=all&sent_since=${FULL.since}`)
    assert.equal(await page.getByTestId('tile-contacted').getAttribute('href'), '/app/outreach')
    assert.equal(await page.locator('[data-testid=ready-held],[data-testid=held-line]').count(), 0, 'hold details belong on the checked list')
    assert.equal(await page.getByTestId('tile-ready').getAttribute('href'), '/app/leads/checked?why=ready', 'the tile opens the list of its 3 ready leads')
    assert.equal(await page.getByTestId('tile-interested').getAttribute('href'), `/app/inbox?status=all&class=positive&sent_since=${FULL.since}`)
    assert.equal(await page.getByTestId('by-signal').count(), 0, 'no second breakdown under the tiles')
    assert.match(await page.getByTestId('latest-leads').textContent(), /Bright Smile Dental/)
    assert.match(await page.getByTestId('latest-replies').textContent(), /Lakeview Dental Group Interested/)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}: no horizontal scroll`)
    assert.deepEqual(writes, [], 'Home writes nothing')
    if (process.env.SHOTS) await sec.screenshot({ path: path.join(process.env.SHOTS, `home-results-${width}.png`) })
    out.push(`${width}: ready and activity links, latest leads and replies`)
    if (width === 1280) {   // Interested opens Inbox filtered to interested replies (the API's class filter), with a way back to all
      await page.getByTestId('tile-interested').click()
      await page.getByTestId('class-filter').waitFor({ timeout: 20000 })
      assert.ok(inboxUrls.some(q => /class=positive/.test(q) && q.includes(`sent_since=${FULL.since}`)), `Inbox asked for the tile's threads (interested, sent in the window): ${JSON.stringify(inboxUrls)}`)
      assert.match(await page.getByTestId('class-filter').textContent(), /reply from a person to an email sent since .* whose latest reply is interested, as counted on Home/, 'the Inbox says it lists what the tile counts')
      // Hermes review of #1156 (1): an empty FILTERED list is the filter's, never "No replies yet" (this workspace has one)
      assert.equal(await page.getByTestId('inbox-empty').textContent(), 'No conversations match this filter.')
      const before = inboxUrls.length
      await page.getByRole('button', { name: 'Show all replies' }).click()
      await page.getByTestId('class-filter').waitFor({ state: 'detached', timeout: 20000 })
      assert.ok(!new URL(page.url()).searchParams.has('class') && !new URL(page.url()).searchParams.has('sent_since'), `Show all replies drops ?class and ?sent_since from the URL: ${page.url()}`)
      for (let i = 0; i < 100 && !inboxUrls.slice(before).some(q => !/class=|sent_since=/.test(q)); i++) await page.waitForTimeout(100)
      assert.ok(inboxUrls.slice(before).some(q => !/class=|sent_since=/.test(q)), `Inbox asked again without either filter: ${JSON.stringify(inboxUrls.slice(before))}`)
      await page.getByText('pat@older.example').first().waitFor({ timeout: 20000 })   // unfiltered: the older thread is listed
      assert.equal(await page.getByTestId('inbox-empty').count(), 0)
      out.push('Interested opens Inbox filtered (empty filter says so, not "No replies yet"); Show all replies clears the filter and the URL and lists the older thread')
      // a hand-edited date filter is said, never silently widened
      await page.goto(base + '/app/inbox?status=all&sent_since=yesterday', { waitUntil: 'networkidle' })
      await page.getByTestId('since-bad').waitFor({ timeout: 20000 })
      assert.match(await page.getByTestId('since-bad').textContent(), /date filter is not valid, so every thread is shown/)
      out.push('a malformed sent_since is said')
    }
    await ctx.close()
  }
  for (const width of [1280, 390]) { const { ctx, page } = await open(width, ZERO)
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await page.getByTestId('home-results-empty').count(), 0)
    assert.equal(await page.getByTestId('home-results').count(), 0)
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `home-empty-${width}.png`) })
    assert.equal(await page.locator('[data-testid^=tile-]').count(), 0)
    assert.ok(await page.getByTestId('app-search-start').getByRole('button', { name: 'Start search' }).isEnabled())
    assert.equal(await page.getByTestId('new-search').count(), 0)
    out.push('empty workspace: one search form and no empty results or tiles'); await ctx.close() }
  { const { ctx, page } = await open(390, OFF)
    await page.getByTestId('reading-off').waitFor({ timeout: 20000 })
    assert.deepEqual(await page.getByTestId('results-by-signal').locator('tbody tr').allTextContents(), ['Hiring22UnknownUnknown', 'Raised funding12UnknownUnknown', 'No signal type1000'])
    assert.match(await page.getByTestId('reading-off').textContent(), /Reply counts are unknown.*New Gmail connections allow sending only.*Review mailbox settings/)
    assert.equal(await page.getByTestId('reading-off').getByRole('link').getAttribute('href'), '/app/settings#gmail')
    for (const id of ['replied', 'interested']) assert.match(await page.getByTestId(`tile-${id}`).textContent(), /unknown/, `${id}: unknown, not a number`)
    assert.equal(await page.getByTestId('tile-contacted').textContent(), '4Contacted')
    assert.equal(await page.getByTestId('by-signal').count(), 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, '390: no horizontal scroll')
    out.push('reply reading off: Replied and Interested unknown, with a link to review mailbox permissions'); await ctx.close() }
  // Check bookmarked hold filters directly. The simplified Home no longer lists hold reasons.
  for (const width of [1280, 390]) { const { ctx, page } = await open(width, FULL)
    await page.goto(base + '/app/leads/checked?why=a%20required%20check%20has%20not%20passed')
    await page.getByTestId('checked-list').waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('checked-title').textContent(), '9 leads: held by a required check'); assert.equal(await page.getByTestId('checked-row').count(), 9)
    await page.goto(base + '/app/leads/checked?why=needs%20your%20review')
    await page.getByTestId('checked-list').waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('checked-title').textContent(), '12 leads: need your review')
    assert.equal(await page.getByTestId('checked-row').count(), 12, 'as many rows as the line said')
    assert.deepEqual([...new Set(await page.getByTestId('checked-row').locator('a').evaluateAll(a => a.map(x => x.getAttribute('href'))))].sort(), [`/app/leads?job_id=${JA}`, `/app/leads?job_id=${JC}`], 'each row opens its own scan')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}: no horizontal scroll on the list`)
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `checked-review-${width}.png`) })
    await ctx.close() }
  out.push('checked lists select only the held rows for each reason across scans')
  // ready leads in two scans: the tile opens the list of ready leads; 7 rows for "7"
  { const two = mk({ scans_checked: 2, scans_in_window: 2, scans: [{ job_id: JA, ready: 4 }, { job_id: JB, ready: 3 }], held: [], companies: [...co(4, JA, ''), ...co(3, JB, '')] })
    const { ctx, page } = await open(390, FULL, two)
    await page.getByTestId('ready-scans').waitFor({ timeout: 20000 })
    assert.match(await page.getByTestId('tile-ready').textContent(), /^7Ready leadsIn 2 scans$/)
    assert.equal(await page.getByTestId('tile-ready').getAttribute('href'), '/app/leads/checked?why=ready')
    await page.getByTestId('tile-ready').click(); await page.getByTestId('checked-list').waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('checked-title').textContent(), '7 ready leads'); assert.equal(await page.getByTestId('checked-row').count(), 7)
    out.push('ready in two scans: the tile opens 7 rows'); await ctx.close() }
  // #1833: a ready row whose recorded verdict is rejected / no_mx says "This address can't receive email" (never the address);
  // a usable address still shows. Rendered on the real production build, both widths.
  for (const width of [1280, 390]) {
    const det = (email, undeliverable) => ({ signal: 'Opened a second location', event_date: '2026-11-10', day_verified: true, contact_name: 'Dana Ruiz', contact_title: 'Owner', email, ...(undeliverable ? { email_undeliverable: true } : {}) })
    const bad = mk({ scans_checked: 1, scans_in_window: 1, scans: [{ job_id: JA, ready: 3 }], held: [], companies: [
      // The recorded verdicts are rejected (u-1) and no_mx (u-2). These rows carry the address AND the flag, so the page must
      // hide the address on the flag alone: without the row's email_undeliverable branch the address is printed and this fails.
      { lead_id: 'u-1', company: 'Rejected Co', job_id: JA, ready: true, reason: '', details: det('dana@rejected.example', true) },
      { lead_id: 'u-2', company: 'Bounced Co', job_id: JA, ready: true, reason: '', details: det('dana@bounced.example', true) },
      { lead_id: 'u-3', company: 'Usable Co', job_id: JA, ready: true, reason: '', details: det('dana@usable.example', false) }] })
    const { ctx, page } = await open(width, FULL, bad)
    await page.goto(`${base}/app/leads/checked?why=ready`); await page.getByTestId('checked-list').waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('checked-row').count(), 3)
    const emailOf = async i => (await page.getByTestId('checked-row').nth(i).locator('dd').nth(3).textContent()).trim()
    assert.equal(await emailOf(0), "This address can't receive email", `${width}px: a rejected address row says so`)
    assert.equal(await emailOf(1), "This address can't receive email", `${width}px: a no_mx address row says so`)
    assert.equal(await emailOf(2), 'dana@usable.example', `${width}px: a usable address still shows`)
    const text = (await page.getByTestId('checked-list').textContent()) ?? ''
    assert.ok(!/rejected\.example|bounced\.example/.test(text), `${width}px: no undeliverable address is printed`)
    assert.ok(text.includes('dana@usable.example'), `${width}px: the usable address is printed (the check above is not vacuous)`)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `${width}px: no horizontal scroll`)
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `checked-undeliverable-1833-${width}.png`) })
    out.push(`1833 at ${width}px: rejected and no_mx ready rows say "This address can't receive email", a usable address shows`); await ctx.close() }
  // finding 2: a limit cut the count: "or more", and how many leads were checked - never a total that is not one
  { const cut = mk({ capped: true, leads_checked: 600, leads_in_window: 1000, scans_checked: 3, scans_in_window: 5, scans: [{ job_id: JA, ready: 2 }], held: [{ reason: 'needs your review', count: 3, job_id: JB, scans: 1 }], companies: [...co(2, JA, ''), ...co(3, JB, 'needs your review')] })
    for (const width of [1280, 390]) {
      const { ctx, page } = await open(width, FULL, cut)
      await page.getByTestId('ready-partial').waitFor({ timeout: 20000 })
      assert.equal((await page.getByTestId('tile-ready').textContent()).replace(/\s+/g, ' '), '2 or moreReady leadsFirst 600 of 1000 leads checked, newest scans first')
      assert.equal(await page.getByTestId('ready-held').count(), 0)
      // the count falls back to lead rows, which can repeat a company, and says so
      assert.equal(await page.getByTestId('new-leads').textContent(), '(4 found; a company found more than once counts each time)')
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}: no horizontal scroll`)
      // a viewport taller than the section, or the part below the fold is captured blank (main scrolls inside its own box)
      if (process.env.SHOTS) { await page.setViewportSize({ width, height: 1400 }); await page.evaluate(() => document.fonts.ready); await page.getByTestId('home-results').screenshot({ path: path.join(process.env.SHOTS, `home-results-limit-${width}.png`) }) }
      await ctx.close()
    }
    out.push('limit reached: ready or more, exact scope, and a lead-row count that says it repeats companies') }
  // Zero Ready never produces a misleading tile. The checked list must still contain every held lead.
  { const zero = mk({ scans_checked: 3, scans_in_window: 3, scans: [], held: [{ reason: 'needs your review', count: 12, job_id: null, scans: 3 }, { reason: 'a required check has not passed', count: 1, job_id: JC, scans: 1 }], companies: [...co(6, JA, 'needs your review'), ...co(6, JB, 'needs your review'), ...co(1, JC, 'a required check has not passed')] })
    const { ctx, page } = await open(390, FULL, zero)
    await page.getByTestId('home-results').waitFor()
    assert.equal(await page.getByTestId('tile-ready').count(), 0)
    assert.equal(await page.getByTestId('ready-held').count(), 0)
    assert.equal(await page.getByTestId('tile-contacted').textContent(), '4Contacted')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, '390: no horizontal scroll')
    if (process.env.SHOTS) await page.getByTestId('home-results').screenshot({ path: path.join(process.env.SHOTS, 'home-ready-zero-390.png') })
    await page.goto(base + '/app/leads/checked'); await page.getByTestId('checked-list').waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('checked-title').textContent(), '13 leads checked'); assert.equal(await page.getByTestId('checked-row').count(), 13)
    out.push('0 ready: empty tile hidden; all 13 checked leads remain accessible by URL'); await ctx.close() }
  { const { ctx, page } = await open(1280, FULL, 'fail')
    await page.getByTestId('ready-unread').waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('ready-held').count(), 0, 'no breakdown when the check failed')
    assert.match(await page.getByTestId('tile-ready').textContent(), /could not be checked.*Could not check/)
    assert.equal(await page.getByTestId('tile-contacted').textContent(), '4Contacted', 'the other tiles still show')
    out.push('ready check failed: says so, never 0'); await ctx.close() }
  { const { ctx, page } = await open(1280, 'fail')
    await page.getByTestId('results-unread').waitFor({ timeout: 20000 })
    assert.equal(await page.getByTestId('home-results').count(), 0, 'a failed read shows no tiles (never zeros)')
    out.push('failed read: says so'); await ctx.close() }
  for (const width of [1280, 390]) { const { ctx, page } = await open(width, ZERO, READY, 'fail')
    const notice = page.getByTestId('history-unread')
    await notice.waitFor({ timeout: 20000 })
    assert.equal(await notice.textContent(), 'Recent search history could not be loaded. Refresh to retry.')
    assert.equal(await page.getByTestId('home-results').count(), 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${width}: no horizontal scroll`)
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `home-history-unread-${width}.png`) })
    out.push(`${width}: unread search history explains the failure`); await ctx.close() }
  console.log(`home results UI check passed (real build): ${out.join('; ')}`)
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
