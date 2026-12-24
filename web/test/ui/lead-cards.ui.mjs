// Rendered check for the Leads list and the lead card it opens. NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/lead-cards.ui.mjs   (SHOTS=<dir> also saves screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts, and EVERY /api/* CALL ANSWERED
// FROM A STUB in the browser: no scan, no draft is really created, nothing is sent. Off-host requests are aborted.
// Leads is one line per lead (1fe79dd6); a lead's card opens in the panel beside the list. It proves, on the rendered page:
//   1. the card shows company, contact, one line of why, source link + date, and its actions; "Why we picked them" is
//      closed and, opened, holds the reason with its source and date only (c83cebdc), never a high-intent claim;
//   1b. the contact's uncertainty is visible beside it on the card: name-guessed website (Instinct's repro),
//      conflicting websites, restricted inbox, past-title people; only cited/own-site/user-checked reads "Confirmed";
//   2. "Write a message" on an eligible lead sends one POST /api/outreach { lead_id } per attempt (the existing draft
//      action), even on a double click against a slow server; after a failure it can be retried; a made draft opens in
//      Outreach (a11287f4); back on Leads the lead is still under To decide, marked Draft written, and moves to Approved
//      only once its email is approved (#2611); nothing else is written;
//   3. held leads omit the draft action and show the reason (no email, window, timing);
//   4. Reject opens an optional-reason step (presets, free text, Cancel/Escape writes nothing and Escape leaves the lead
//      open); Confirm reject sends the existing quarantine POST with "Rejected: <reason>" (or just "Rejected" with none);
//      the lead leaves To decide, the result line says so and the card shows its reason under Rejected; Undo (on the card
//      or the result) sends its DELETE;
//   5. an interrupted (HELD) enrichment lookup surfaces with its exact cost wording; the owner's Retry posts
//      /api/leads/<id>/enrich-retry once, and the notice clears when nothing is held;
//   6. (#2591) a lead reached on LinkedIn offers "Draft for LinkedIn" only when the leads list turns it on; the draft opens in
//      the card from one GET, its note copies, its profile link is the card's own, and nothing is written;
//   and the list itself (#1038): dense rows, sort that survives a reload, a lead opened from its own address, and a
//   390px phone where neither the list nor the opened card widens the page.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
import { createRequire } from 'node:module'
const UNVERIFIED_COST = 'Retry unavailable: what this lookup costs on your Apollo account has not been verified, so it stays held and no new lookup is made. Whether the earlier interrupted attempt was already billed is not known. Apollo documents contact search as 0 credits on current plans, but older plans can differ. It can be retried once the cost on your account is confirmed.'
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-leadcards-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const JOB = 'b'.repeat(24)
const ICP = { summary: 'Growing dental practices', who: ['Practice owner'], industries: ['Dental'], sizes: [], where: ['Ohio'], signals: ['new location'], exclude: [] }
const lead = (id, company, over = {}) => ({ id, name: '', company, contact: null, signal: `${company} opened a second office`, source_url: `https://www.news.example/${id.slice(0, 4)}`, score: 70, evidence_excerpt: over.contact ? `${company} opened a second office. Contact ${over.contact}.` : `${company} opened a second office`, event_date: '2026-10-01', date_status: 'unverified', confidence: 80, review_reason: null, company_domain: null, human_confirmed_at: null, human_confirmed_from: null, fit: 4, intent: 3, action: 3, why: `${company} is a two-location practice that matches your dental owner profile. More detail follows.`, signals: null, icp_match: null, enrichments: [], events: [], ...over })
const dom = (site, token, url = 'https://www.news.example/x') => ({ connector: 'sitecrawl', kind: 'domain', value: `${site}|${token}`, label: `domain-basis-v1:${token}`, source_url: url, source_date: '2026-10-20', confidence: null })
const row = (kind, value) => ({ connector: 'sitecrawl', kind, value, label: null, source_url: 'https://name-guessed.example/team', source_date: '2026-10-20', confidence: null })
const LEADS = [
  lead('a'.repeat(24), 'Bright Dental', { contact: 'hello@brightdental.example', enrichments: [{ connector: 'signals:greenhouse-gtm', kind: 'hiring', value: 'Senior Sales Ops Manager - posted 2026-10-01', label: 'Requested role: sales operations manager; London', confidence: 70, source_url: 'https://boards.greenhouse.io/bright/jobs/1', source_date: '2026-10-01' }, { connector: 'signals:greenhouse', kind: 'hiring', value: '6 open roles', label: 'Account Executive', confidence: 70, source_url: 'https://boards.greenhouse.io/bright', source_date: '2026-10-20' }, { connector: 'signals:careers-gtm', kind: 'hiring', value: 'Open role on its careers page: CRM Administrator', label: 'Requested role: CRM administrator; CRM Administrator listed on the Bright Dental careers page', confidence: 60, source_url: 'https://brightdental.example/careers/crm', source_date: '2026-10-28' }, { connector: 'signals:careers-gtm', kind: 'hiring', value: 'Open role on its careers page: RevOps Lead - posted 2026-10-15', label: 'Requested role: revops lead; Greenhouse first-published date read from the linked posting; RevOps Lead at Bright Dental', confidence: 60, source_url: 'https://boards.greenhouse.io/bright/jobs/77', source_date: '2026-10-15' }, { connector: 'signals:careers-gtm', kind: 'hiring-role', value: 'Open role on its careers page: Sales Ops Lead - posted 2026-03-01', label: 'Long-open: first published 2026-03-01, older than the last 90 days (repost history unknown, not renewed demand); requested role: sales ops lead; Sales Ops Lead', confidence: null, source_url: 'https://boards.greenhouse.io/bright/jobs/78', source_date: '2026-03-01' }, { connector: 'signals:greenhouse-gtm', kind: 'hiring-role', value: 'Office Manager', label: 'Board listing audit (all listed titles): title listed on the board; its posting date was not read', confidence: null, source_url: 'https://boards.greenhouse.io/bright', source_date: '2026-10-21' }] }),
  lead('c'.repeat(24), 'Lakeside Smiles'),
  lead('d'.repeat(24), 'Old Town Dental', { contact: 'info@oldtown.example', window_held: true }),
  // Instinct's repro: website guessed from the name, crawled address on it, a listed person.
  lead('e'.repeat(24), 'Pico Dental', { contact: 'hello@name-guessed.example', enrichments: [dom('name-guessed.example', 'name_probe', 'https://name-guessed.example/'), row('email', 'hello@name-guessed.example'), row('person', 'Dana Smith, Practice owner')] }),
  lead('f'.repeat(24), 'Twin Dental', { contact: 'hello@a-dental.example', enrichments: [dom('a-dental.example', 'name_probe'), dom('b-dental.example', 'evidence_link_domain_label'), row('email', 'hello@a-dental.example')] }),
  lead('1'.repeat(24), 'Quiet Dental', {
    contact: 'privacy@quietdental.example', evidence_excerpt: 'Quiet Dental opened a second office',
    enrichments: [{ ...row('email', 'privacy@quietdental.example'), source_url: 'https://quietdental.example/privacy' }],
  }),
  lead('2'.repeat(24), 'Former Dental', { contact: 'hello@formerdental.example', enrichments: [row('person', 'Pat Lee, Former practice owner')] }),
  // #1837: the full three-action row (Approve held - no email; Message on LinkedIn; Reject) under a long one-line summary.
  lead('3'.repeat(24), 'Northgate Dental', { signal: 'Northgate Dental opened a second office in Columbus, OH and is expanding its front-desk team across both locations this quarter', why: null, source_kind: 'discover', enrichments: [{ connector: 'discover', kind: 'person', value: 'Dana Ruiz, Practice Owner', label: null, source_url: 'https://northgate.example/team', source_date: '2026-10-20', confidence: null }, { connector: 'discover', kind: 'linkedin', value: 'https://www.linkedin.com/in/dana-ruiz', label: 'linked from a public page', source_url: 'https://northgate.example/team', source_date: '2026-10-20', confidence: null }] }),
]
const LI_NOTE = 'Hi Dana, I saw the October 1, 2026 news about Northgate Dental. I would be glad to connect.'
let outreachMode = 'ok'
let heldMode = false; const retryCalls = []
let linkedinDrafts = false; const linkedinDraftCalls = [] // #2591 row 6: the leads list's linkedin_drafts flag, and each draft read
// Separate validated search-view receipts from product writes on the Leads page.
const feedbackPath = '/api/leads/' + 'c'.repeat(24) + '/feedback'
LEADS[1].useful_feedback_id = null
const writes = []; const outreachBodies = []; const quarantineCalls = []
const drafted = [] // leads with a draft made from them: the campaign record Leads reads its tabs from
const approvedEmails = new Set() // leads whose email was approved in Outreach (#2611): only these are under Approved
const DRAFT_ID = 'e'.repeat(24)
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1280, height: 1000 } })
await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
// One API stub for every context in this file: register it on each new context (a context without it
// would hit the real server and see no seeded leads - the first 390px run failed exactly this way).
const routeApi = async route => {
  const req = route.request(); const u = new URL(req.url()); const m = req.method()
  if (u.origin !== base) return route.abort()
  if (!u.pathname.startsWith('/api/')) return route.continue()
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  if (m === 'POST' && u.pathname === '/api/track') {
    const data = req.postDataJSON()
    assert.ok(['view', 'shown', 'ready', 'left'].includes(data.phase))
    assert.deepEqual(data, { event: 'search_view', job_id: JOB, phase: data.phase })
    return json({ ok: true })
  }
  let from = ''; try { from = new URL(req.frame().url()).pathname } catch { /* no frame: not the Leads page */ }
  if (m !== 'GET' && from === '/app/leads') writes.push(`${m} ${u.pathname}`)
  if (u.pathname === feedbackPath) {
    const body = JSON.parse(req.postData())
    assert.equal(body.useful, true)
    if (m === 'POST') {
      assert.equal(body.verdict, 'accept')
      LEADS[1].useful_feedback_id = 'mark1'
      return json({ feedback: { id: 'mark1' } }, 201)
    }
    assert.equal(m, 'DELETE')
    assert.equal(body.id, 'mark1')
    LEADS[1].useful_feedback_id = null
    return json({ reset: true })
  }
  if (u.pathname === '/api/scan/status') return json({ job_id: JOB, status: 'done', lead_count: LEADS.length, icp: ICP, icp_source: 'user', attempts: 1, max_attempts: 3, query: 'Dental practice owners in Ohio opening a new location' })
  if (u.pathname === '/api/leads') return json({ job_id: JOB, status: 'done', hidden_count: 0, leads: LEADS, ...(linkedinDrafts ? { linkedin_drafts: true } : {}) })
  const ld = /^\/api\/leads\/([a-f0-9]{24})\/linkedin-draft$/.exec(u.pathname)
  if (ld && m === 'GET') { linkedinDraftCalls.push(ld[1]); return json({ name: 'Dana Ruiz', profile: 'https://www.linkedin.com/in/dana-ruiz', note: LI_NOTE, message: 'Hi Dana,\n\nI saw the October 1, 2026 news about Northgate Dental.\n\nOpen to a quick chat?\n\nThanks,\nUs', note_max: 200 }) }
  if (u.pathname === '/api/scan/jobs') return json({ jobs: [] })
  if (m === 'GET' && u.pathname === '/api/settings/profile') return json({ sells: 'Practice management software' })
  if (m === 'GET' && u.pathname === '/api/monitors') return json({ monitors: [] })
  if (u.pathname === `/api/campaigns/${JOB}`) return json({ job: { id: JOB }, leads: [], messages: drafted.map((lead_id, i) => ({ id: `${i}`.padStart(24, 'f'), lead_id, to_email: 'hello@brightdental.example', subject: 'Hi', status: approvedEmails.has(lead_id) ? 'approved' : 'draft', created_at: 1, sent_at: null })) })
  if (u.pathname === '/api/outreach' && m === 'POST') {
    const body = JSON.parse(req.postData()); outreachBodies.push(body)
    await new Promise(res => setTimeout(res, 800)) // a slow server: a double click lands while the first request is in flight
    if (outreachMode === 'fail') { outreachMode = 'ok'; return json({ error: 'Could not create the draft right now' }, 500) }
    drafted.push(body.lead_id)
    return json({ id: DRAFT_ID }, 201) // POST /api/outreach answers the new draft's id (app/api/outreach/route.ts)
  }
  const q = /^\/api\/leads\/([a-f0-9]{24})\/quarantine$/.exec(u.pathname)
  if (q) { quarantineCalls.push({ method: m, lead: q[1], body: req.postData() ? JSON.parse(req.postData()) : null }); return json({ quarantined: m === 'POST' }) }
  if (u.pathname === '/api/enrich/held') return json(heldMode ? { held: [{ leadId: 'a'.repeat(24), company: 'Bright Dental', provider: 'apollo', step: 'people', since: 1762000000, costText: UNVERIFIED_COST, retryable: false }] } : { held: [] })
  const er = /^\/api\/leads\/([a-f0-9]{24})\/enrich-retry$/.exec(u.pathname)
  if (er && m === 'POST') { retryCalls.push({ lead: er[1], body: req.postData() ? JSON.parse(req.postData()) : null }); return json({ retried: true, attached: 1, releases: ['apollo people'] }) }
  return json({}, 404)
}
await ctx.route('**/*', routeApi)
const LEADS_URL = `${base}/app/leads?job_id=${JOB}&passive=1`
const page = await ctx.newPage()
const shot = async name => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`), fullPage: true }) }
// Leads is a one-line list (1fe79dd6, owner decision 2026-12-12: lists, not cards). A lead's whole card - proof, contact
// and every action - opens in the panel beside the list when its row is opened, one lead at a time.
const rowsOf = p => p.getByTestId('leads-row')
const rowOf = (p, name) => rowsOf(p).filter({ hasText: name })
const panelCard = (p, name) => p.getByTestId('lead-panel').getByTestId('lead-card').filter({ hasText: name })
const open = async (p, name) => { await rowOf(p, name).getByTestId('open-lead').click(); const card = panelCard(p, name); await card.waitFor({ timeout: 15000 }); return card }
const closePanel = async p => { await p.getByTestId('lead-panel-close').click(); await p.getByTestId('lead-panel').waitFor({ state: 'detached', timeout: 5000 }) }
try {
  // A completed search is distinct from a successful read of its saved leads.
  // A retry is one GET, even on a double click. Failed refreshes keep this job’s rows.
  {
    const recovery = await ctx.newPage()
    let mode = 'http'
    const reads = []
    let release
    const pending = new Promise(resolve => { release = resolve })
    await recovery.route(url => url.pathname === '/api/leads', async route => {
      const req = route.request()
      const params = new URL(req.url()).searchParams
      reads.push([req.method(), params.get('job_id'), params.get('all')])
      if (mode === 'http') return route.fulfill({ status: 503 })
      if (mode === 'malformed') return route.fulfill({ contentType: 'application/json', body: '{"leads":' })
      if (mode === 'other-job') return route.fulfill({ json: { job_id: 'd'.repeat(24), status: 'done', leads: [LEADS[1]] } })
      if (mode === 'bad-row') return route.fulfill({ json: { job_id: JOB, status: 'done', leads: [null] } })
      if (mode === 'slow') await pending
      const all = params.has('all')
      return route.fulfill({ json: { job_id: JOB, status: 'done', hidden_count: all ? 0 : 1, leads: LEADS.slice(0, all ? 2 : 1) } })
    })
    const alert = recovery.getByTestId('lead-read-error')
    const retry = alert.getByRole('button', { name: 'Retry loading leads' })
    const retryFailure = async () => {
      const response = recovery.waitForResponse(r => new URL(r.url()).pathname === '/api/leads')
      await retry.click()
      await (await response).finished()
      await retry.waitFor()
    }
    await recovery.goto(LEADS_URL, { waitUntil: 'networkidle' })
    await retry.waitFor()
    assert.equal(reads.length, 1, 'loading and done share the initial request')
    assert.equal(await recovery.getByTestId('lead-total').count(), 0)
    assert.equal(await recovery.getByTestId('zero-result-reason').count(), 0)
    assert.doesNotMatch(await recovery.locator('body').innerText(), /no leads|0 leads ready/i)
    mode = 'malformed'
    await retryFailure()
    assert.equal(await recovery.getByTestId('lead-total').count(), 0)
    mode = 'slow'
    await retry.evaluate(button => { button.click(); button.click() })
    await alert.getByRole('button', { name: 'Loading…', disabled: true }).waitFor()
    release()
    await rowOf(recovery, 'Bright Dental').waitFor()
    await alert.waitFor({ state: 'detached' })
    mode = 'other-job'
    await recovery.getByRole('button', { name: /Show 1 hidden lead/ }).click()
    await retry.waitFor()
    assert.match(await alert.innerText(), /Showing the last results/)
    assert.equal(await rowOf(recovery, 'Lakeside Smiles').count(), 0)
    assert.ok(await rowOf(recovery, 'Bright Dental').isVisible())
    mode = 'bad-row'
    await retryFailure()
    assert.ok(await rowOf(recovery, 'Bright Dental').isVisible())
    mode = 'ok'
    await retry.click()
    await rowOf(recovery, 'Lakeside Smiles').waitFor()
    await alert.waitFor({ state: 'detached' })
    assert.deepEqual(reads, [null, null, null, '1', '1', '1'].map(all => ['GET', JOB, all]))
    assert.deepEqual(writes, [], 'no new search, enrichment or other write when reloading saved leads')
    await recovery.close()
  }
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  await rowsOf(page).first().waitFor({ timeout: 15000 })
  assert.equal(await rowsOf(page).count(), 8, 'every lead to decide is one row')
  assert.match(await page.getByTestId('result-audience').innerText(), /Dental practice owners in Ohio opening a new location/)
  const contactFilter = page.getByRole('button', { name: /^Email or phone\s+\d+\s+leads?$/ })
  await contactFilter.and(page.getByRole('button', { name: 'Email or phone 3 leads', exact: true })).waitFor()
  await page.getByRole('tab', { name: 'To decide 8', exact: true }).waitFor()
  const totals = page.getByTestId('result-counts')
  assert.deepEqual(await totals.locator('strong').allTextContents(), ['8', '3', '0'])
  const readyBefore = await page.getByTestId('lead-total').innerText()
  assert.match(await rowOf(page, 'Bright Dental').innerText(), /hello@brightdental\.example/)
  assert.doesNotMatch(await rowOf(page, 'Quiet Dental').innerText(), /privacy@/)
  await contactFilter.click()
  assert.equal(await contactFilter.getAttribute('aria-pressed'), 'true')
  assert.equal(await rowsOf(page).count(), 3)
  assert.equal(await rowOf(page, 'Pico Dental').count(), 0, 'name-only domain excluded')
  assert.equal(await rowOf(page, 'Quiet Dental').count(), 0, 'restricted inbox excluded')
  assert.equal(await page.getByTestId('lead-total').innerText(), readyBefore)
  assert.deepEqual(await totals.locator('strong').allTextContents(), ['8', '3', '0'])
  await page.getByTestId('tab-rejected').click()
  assert.equal(await contactFilter.getAttribute('aria-pressed'), 'false')
  assert.deepEqual(await totals.locator('strong').allTextContents(), ['0', '0', '0'])
  await page.getByTestId('tab-review').click()
  await contactFilter.click()
  assert.equal(await rowsOf(page).count(), 8)
  assert.equal(await page.getByTestId('view-cards').count(), 0, 'no Cards view toggle: the list is always one line per lead')
  await shot('rows')

  // 1. The card, opened beside the list: company, contact, one line of why, source link + date, the actions.
  const bright = await open(page, 'Bright Dental')
  assert.match(await bright.textContent(), /hello@brightdental\.example/)
  assert.equal(await bright.getByTestId('contact-status').textContent(), 'Confirmed: address printed on the cited page.')
  assert.match(await bright.textContent(), /Bright Dental is a two-location practice that matches your dental owner profile\./)
  assert.doesNotMatch(await bright.textContent(), /More detail follows/, 'one line of why, not the whole rationale')
  assert.match(await bright.textContent(), /news\.example · claimed event date 1 Oct 2026/)
  assert.ok(await bright.getByRole('heading', { name: 'Bright Dental' }).isVisible())
  const rationale = bright.getByRole('region', { name: 'Why this matched' })
  assert.ok(await rationale.getByRole('heading', { name: 'Why this matched' }).isVisible())
  assert.equal(await bright.getByRole('heading', { name: 'Evidence' }).count(), 0)
  assert.match(await rationale.textContent(), /news\.example · claimed event date 1 Oct 2026/)
  assert.equal(await rationale.getByRole('button', { name: 'Write a message' }).count(), 0)
  assert.equal(await bright.getByRole('link', { name: 'news.example' }).getAttribute('href'), 'https://www.news.example/aaaa')
  assert.equal(await bright.getByRole('button', { name: 'Write a message', exact: true }).isEnabled(), true, 'an eligible lead offers the draft action')
  await shot('panel')
  // The card's "Why we picked them" disclosure is its following sibling. c83cebdc reduced lead details to customer proof:
  // the reason, its source and its date. The research payloads behind it (enrichment rows, hiring provenance) are not
  // shown, and nothing on the page makes a high-intent-style claim from a hiring signal.
  const brightDetails = bright.locator('xpath=following-sibling::details[1]')
  const reason = brightDetails.getByTestId('why-picked-reason')
  assert.equal(await reason.isVisible(), false, 'the disclosure is closed by default')
  await brightDetails.getByText('Why we picked them', { exact: true }).click()
  await reason.waitFor()
  assert.equal(await reason.textContent(), 'Bright Dental is a two-location practice that matches your dental owner profile — source: news.example, date: claimed event date 1 Oct 2026.')
  assert.equal(await reason.getByRole('link', { name: 'news.example' }).getAttribute('href'), 'https://www.news.example/aaaa')
  assert.equal(await brightDetails.getByText(/Senior Sales Ops Manager/).first().isVisible(), false, 'enrichment payloads stay out of the details')
  assert.equal(await page.getByText(/high.intent/i).count(), 0, 'no high-intent-style claim anywhere on the page')
  assert.equal(await page.getByText(/Hiring for Sales Ops Lead/).count(), 0, 'a long-open posting is never rendered as current hiring')
  await shot('why-picked')
  await brightDetails.getByText('Why we picked them', { exact: true }).click()
  assert.equal(await reason.isVisible(), false)

  // 1b. The contact's uncertainty is on the card beside the contact.
  const pico = await open(page, 'Pico Dental')
  // #1037: a person on a site only guessed by name is never presented as the buyer: the card shows the address and names nobody
  assert.match(await pico.textContent(), /hello@name-guessed\.example/)
  assert.doesNotMatch(await pico.textContent(), /Dana Smith/)
  assert.equal(await pico.getByTestId('contact-status').isVisible(), true)
  assert.equal(await pico.getByTestId('contact-status').textContent(), 'Unconfirmed - name match only: name-guessed.example: found by name search, not linked from the source. No buyer named on the company\'s own site.')
  assert.equal(await pico.getByRole('button', { name: 'Write a message', exact: true }).count(), 0)
  assert.equal(await pico.getByTestId('approve-hold').isVisible(), true)
  assert.equal(await pico.getByRole('button', { name: 'Confirm company website' }).isVisible(), true)
  const twin = await open(page, 'Twin Dental')
  assert.equal(await twin.getByRole('button', { name: 'Confirm all listed websites and addresses' }).isVisible(), true)
  assert.match(await twin.getByTestId('contact-status').textContent(), /^Unconfirmed - name match only: several websites recorded \(a-dental\.example, b-dental\.example\); which one is theirs is not settled\./)
  assert.match(await (await open(page, 'Quiet Dental')).getByTestId('contact-status').textContent(), /Restricted inbox \(privacy\): not a sales contact\./)
  const former = await open(page, 'Former Dental')
  assert.doesNotMatch(await former.textContent(), /Pat Lee/)
  assert.match(await former.getByTestId('contact-status').textContent(), /Listed people have past, negated or assistant titles; no current buyer named\./)

  // 3. Held leads omit the draft action and explain the hold on the card.
  const old = await open(page, 'Old Town Dental')
  assert.equal(await old.getByRole('button', { name: 'Write a message', exact: true }).count(), 0)
  assert.match(await old.textContent(), /Can't approve yet\. Outside the time window/)
  const lakeside = await open(page, 'Lakeside Smiles')
  assert.equal(await lakeside.getByRole('button', { name: 'Write a message', exact: true }).count(), 0)
  assert.match(await lakeside.textContent(), /No contact found yet[\s\S]*Can't approve yet\. No published email address to draft to yet/)
  assert.deepEqual(writes, [], 'nothing written by loading the page and opening leads')

  // 4. Reject asks for an optional reason; Cancel and Escape write nothing (Escape cancels the reject step, not the panel).
  await lakeside.getByRole('button', { name: 'Reject' }).click()
  const reasonRow = lakeside.getByTestId('reject-reason'); await reasonRow.waitFor()
  assert.deepEqual(await reasonRow.getByRole('button').allTextContents(), ['i', 'Wrong industry', 'Wrong location', 'Wrong timing', 'Competitor', 'Already a customer', 'Not useful', 'Confirm reject', 'Cancel']) // the (i) holds what rejecting does; no person on this lead, so no 'Wrong person'
  await reasonRow.getByRole('button', { name: 'Cancel' }).click()
  assert.equal(await lakeside.getByTestId('reject-reason').count(), 0)
  await lakeside.getByRole('button', { name: 'Reject' }).click()
  await lakeside.getByLabel('Reason (optional)').press('Escape')
  assert.equal(await lakeside.getByTestId('reject-reason').count(), 0)
  assert.equal(await lakeside.isVisible(), true, 'Escape in the reason box leaves the lead open')
  assert.deepEqual(quarantineCalls, [], 'cancelling writes nothing')
  // A preset reason.
  await lakeside.getByRole('button', { name: 'Reject' }).click()
  await lakeside.getByTestId('reject-reason').getByRole('button', { name: 'Wrong industry' }).click()
  await shot('reject-reason')
  await lakeside.getByRole('button', { name: 'Confirm reject' }).click()
  // The rejected lead leaves To decide; the result line says so, and the lead is under Rejected with its reason.
  const result = page.getByTestId('card-result')
  await result.getByText(/Lakeside Smiles \(Wrong industry\) left the list\./).waitFor()
  assert.equal(await rowOf(page, 'Lakeside Smiles').count(), 0, 'the rejected lead left To decide')
  await page.getByTestId('tab-rejected').click()
  await rowOf(page, 'Lakeside Smiles').waitFor()
  assert.match(await lakeside.textContent(), /^LSLakeside Smiles Rejected[\s\S]*Rejected: Wrong industryiKept with its evidence; it will not be drafted, sent or exported\./)
  await shot('after-reject')
  await lakeside.getByRole('button', { name: 'Undo' }).click()
  await page.getByTestId('tab-review').click()
  await rowOf(page, 'Lakeside Smiles').waitFor()
  await lakeside.getByRole('button', { name: 'Reject' }).waitFor()
  // No reason at all: just "Rejected" (Enter in the box confirms); Undo from the result line, with the panel closed.
  await lakeside.getByRole('button', { name: 'Reject' }).click()
  await lakeside.getByLabel('Reason (optional)').press('Enter')
  await result.getByText(/^Lakeside Smiles left the list\./).waitFor()
  await closePanel(page)
  await result.getByRole('button', { name: 'Undo' }).click()
  await rowOf(page, 'Lakeside Smiles').waitFor()
  assert.equal(await (await open(page, 'Lakeside Smiles')).getByRole('button', { name: 'Reject' }).isVisible(), true)
  const C = 'c'.repeat(24)
  assert.deepEqual(quarantineCalls, [
    { method: 'POST', lead: C, body: { reason: 'Rejected: Wrong industry', feedback_reason: 'wrong_industry' } }, { method: 'DELETE', lead: C, body: {} },
    { method: 'POST', lead: C, body: { reason: 'Rejected' } }, { method: 'DELETE', lead: C, body: {} },
  ])

  // 2. "Write a message" on an eligible lead sends one POST /api/outreach { lead_id } per attempt (the existing draft
  //    action), even on a double click against a slow server; after a failure it can be retried. A draft that is made opens
  //    in Outreach for review (a11287f4): nothing is sent.
  const brightAgain = await open(page, 'Bright Dental')
  outreachMode = 'fail'
  await brightAgain.getByRole('button', { name: 'Write a message', exact: true }).dblclick()
  // A 500 cannot prove the save failed. Show the safe recovery action and
  // never pass a server-provided error message through to the customer.
  await brightAgain.getByText('We couldn’t confirm whether the draft was saved. Check Drafts before trying again.', { exact: true }).waitFor()
  assert.equal(await brightAgain.getByText('Could not create the draft right now').count(), 0)
  assert.equal(outreachBodies.length, 1, 'a double click while the request is in flight sends one request')
  assert.equal(await brightAgain.getByRole('button', { name: 'Write a message', exact: true }).isEnabled(), true, 'retry is possible after a failure')
  await brightAgain.getByRole('button', { name: 'Write a message', exact: true }).dblclick()
  await page.waitForURL(url => url.pathname === '/app/outreach' && url.searchParams.get('message_id') === DRAFT_ID && url.searchParams.get('job_id') === JOB, { timeout: 15000 })
  assert.deepEqual(outreachBodies, [{ lead_id: 'a'.repeat(24) }, { lead_id: 'a'.repeat(24) }], 'one request per attempt: the failed one and the retry')
  assert.deepEqual(writes, [`POST /api/leads/${C}/quarantine`, `DELETE /api/leads/${C}/quarantine`, `POST /api/leads/${C}/quarantine`, `DELETE /api/leads/${C}/quarantine`, 'POST /api/outreach', 'POST /api/outreach'], 'no other writes')
  // #2611: back on Leads, writing and opening the draft has not approved the lead: it is still under To decide, marked
  // Draft written, and Approved counts none.
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  await rowsOf(page).first().waitFor({ timeout: 15000 })
  await page.waitForFunction(() => /Approved 0/.test(document.querySelector('[data-testid=tab-approved]')?.textContent ?? ''))
  assert.match(await rowOf(page, 'Bright Dental').textContent(), /Draft written/)
  const written = await (await open(page, 'Bright Dental')).textContent()
  assert.match(written, /^BDBright Dental Draft written/)
  assert.doesNotMatch(written, /Approved/)
  await closePanel(page)
  // Approving its email in Outreach is what moves it to Approved.
  approvedEmails.add('a'.repeat(24))
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  await rowsOf(page).first().waitFor({ timeout: 15000 })
  await page.waitForFunction(() => ![...document.querySelectorAll('[data-testid=leads-row]')].some(r => r.textContent.includes('Bright Dental')))
  await page.getByTestId('tab-approved').click()
  assert.match(await rowOf(page, 'Bright Dental').textContent(), /Approved/)
  assert.match(await (await open(page, 'Bright Dental')).textContent(), /^BDBright Dental Approved/)
  await closePanel(page)

  // A personal usefulness mark and undo survive navigation without approving any message.
  const previous = writes.length
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  await open(page, 'Lakeside Smiles')
  const mark = page.getByRole('button', { name: 'Mark useful for Lakeside Smiles' })
  const undo = page.getByRole('button', { name: 'Undo useful mark for Lakeside Smiles' })
  await mark.click()
  await undo.waitFor({ timeout: 5000 })
  await page.reload({ waitUntil: 'networkidle' })
  await undo.click({ timeout: 5000 })
  await mark.waitFor({ timeout: 5000 })
  assert.deepEqual(writes.slice(previous), [`POST ${feedbackPath}`, `DELETE ${feedbackPath}`])
  await closePanel(page)

  // 5. A HELD (interrupted) enrichment lookup surfaces with its exact cost wording; the owner's Retry posts once and the notice clears.
  heldMode = true
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  const heldSection = page.getByTestId('enrich-held')
  await heldSection.waitFor()
  assert.match(await heldSection.textContent(), /Contact enrichment needs attention/)
  assert.match(await heldSection.textContent(), /Bright Dental/)
  assert.equal(await heldSection.getByTestId('enrich-held-cost').textContent(), UNVERIFIED_COST)
  await heldSection.scrollIntoViewIfNeeded(); await shot('enrich-held')
  const retryBtn = heldSection.getByTestId(`enrich-retry-${'a'.repeat(24)}-apollo-people`)
  assert.equal(await retryBtn.isDisabled(), true, 'with the account cost unverified the retry action is disabled')
  assert.deepEqual(retryCalls, [], 'nothing was posted')
  heldMode = false // the retry cleared it
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  assert.equal(await page.getByTestId('enrich-held').count(), 0, 'the notice clears once nothing is held')
  // #1837: at 390x844 the full action row (draft held - no email; Message on LinkedIn; Reject) and the summary text stay
  // inside the phone - the row wraps instead of forcing the column wider than the viewport (prod clipped the row's
  // right edge and the summary's left edge with no sideways scroll). On a phone the lead opens over the list.
  const ctx390 = await b.newContext({ viewport: { width: 390, height: 844 } })
  await ctx390.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx390.route('**/*', routeApi)
  const p390 = await ctx390.newPage()
  await p390.goto(LEADS_URL, { waitUntil: 'networkidle' })
  await rowsOf(p390).first().waitFor({ timeout: 15000 })
  const north = await open(p390, 'Northgate Dental')
  assert.equal(await p390.evaluate(() => document.documentElement.scrollWidth <= 390), true, 'the page never grows wider than a 390px phone')
  const actions = north.getByTestId('card-actions')
  await actions.getByRole('link', { name: 'Message on LinkedIn' }).waitFor()
  for (const el of await actions.locator('button, a').all()) {
    const r = await el.boundingBox()
    assert.ok(r && r.x >= -0.5 && r.x + r.width <= 390.5, `every action stays inside 390px, got ${JSON.stringify(r)}`)
  }
  const whyText = 'Northgate Dental opened a second office in Columbus, OH and is expanding its front-desk team across both locations this quarter'
  const wr = await north.getByText(whyText, { exact: true }).boundingBox()
  const cr = await north.boundingBox()
  assert.ok(wr && cr && wr.x >= cr.x - 0.5 && wr.x + wr.width <= cr.x + cr.width + 0.5, `the summary line stays inside its card: ${JSON.stringify({ wr, cr })}`)
  if (process.env.SHOTS) await p390.screenshot({ path: path.join(process.env.SHOTS, 'panel-390.png') })
  await ctx390.close()

  // #2591 row 6: a lead reached on LinkedIn offers no LinkedIn draft unless the leads list turns it on. On, the draft opens in the
  // card from one read, its note can be copied, and the profile link is the card's own; nothing is written.
  let north2 = await open(page, 'Northgate Dental')
  await north2.getByTestId('reach-linkedin').waitFor()
  assert.equal(await north2.getByTestId('draft-linkedin').count(), 0, 'no LinkedIn draft while it is off')
  linkedinDrafts = true
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  north2 = await open(page, 'Northgate Dental')
  const writesBeforeLinkedin = writes.length
  await north2.getByTestId('draft-linkedin').click()
  const liDraft = north2.getByTestId('linkedin-draft')
  const liNote = liDraft.locator('textarea').first()
  await liNote.waitFor()
  assert.equal(await liNote.inputValue(), LI_NOTE, 'the note is shown to edit')
  await liDraft.getByText(`${LI_NOTE.length} of 200 characters`).waitFor()
  await liDraft.getByRole('button', { name: 'Copy' }).first().click()
  await liDraft.getByText('Copied. Nothing was sent.').waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), LI_NOTE)
  assert.equal(await liDraft.getByRole('link', { name: "Open Dana Ruiz's profile" }).getAttribute('href'), await north2.getByTestId('reach-linkedin').getAttribute('href'))
  assert.deepEqual(linkedinDraftCalls, ['3'.repeat(24)])
  assert.equal(writes.length, writesBeforeLinkedin, 'a LinkedIn draft writes nothing')
  linkedinDrafts = false

  // #1038: the list - 16 dense rows, fit/date sort that survives a reload, a lead that opens from its own address, and a
  // 390px phone gets the same list with the page itself never widening (it scrolls inside).
  // A scenario-local /api/leads override seeds 16 rows; the shared 8-lead fixture above is untouched.
  const tblLeads = Array.from({ length: 16 }, (_, k) => {
    const i = k + 1
    return lead(String.fromCharCode(102 + i).repeat(24), `Table Co ${i}`, {
      fit: i, event_date: `2026-10-${String(17 - i).padStart(2, '0')}`,
      enrichments: i <= 2 ? [row('person', `Person ${i}, Practice owner`)] : [],
    })
  })
  const tblRoute = route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ job_id: JOB, status: 'done', hidden_count: 0, leads: tblLeads }) })
  const tblMatch = u => u.pathname === '/api/leads'
  await ctx.route(tblMatch, tblRoute)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(LEADS_URL, { waitUntil: 'networkidle' })
  await page.getByTestId('leads-table').waitFor()
  const trows = rowsOf(page)
  assert.equal(await trows.count(), 16, 'every lead is a table row')
  let fullyVisible = 0
  for (const r of await trows.all()) { const bb = await r.boundingBox(); if (bb && bb.y >= 0 && bb.y + bb.height <= 900) fullyVisible++ }
  assert.ok(fullyVisible >= 15, `15+ rows visible at 1440x900 without scrolling, got ${fullyVisible}`)
  const firstRowId = async () => trows.first().getAttribute('data-lead-id')
  assert.equal(await firstRowId(), 'v'.repeat(24), 'default sort: highest fit first')
  assert.equal(await page.getByRole('columnheader').filter({ has: page.getByTestId('sort-fit') }).getAttribute('aria-sort'), 'descending')
  await page.getByTestId('sort-fit').click()
  assert.equal(await firstRowId(), 'g'.repeat(24), 'clicking fit reverses the order')
  await page.reload({ waitUntil: 'networkidle' })
  await page.getByTestId('leads-table').waitFor()
  assert.equal(await firstRowId(), 'g'.repeat(24), 'the sort choice survives a reload')
  await page.getByTestId('sort-date').click()
  assert.equal(await firstRowId(), 'g'.repeat(24), 'date sort: newest first (2026-10-16 is lead g)')
  await page.getByTestId('sort-date').click()
  assert.equal(await firstRowId(), 'v'.repeat(24), 'date sort toggled: oldest first (2026-10-01 is lead v)')
  assert.equal(await page.getByRole('columnheader').filter({ has: page.getByTestId('sort-date') }).getAttribute('aria-sort'), 'ascending')
  if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'leads-table-1440.png') })
  // A lead has its own address (?lead=<id>): opening a row puts it in the address, and a reload opens the same lead.
  await trows.first().getByTestId('open-lead').click() // date sort, oldest first: lead v, Table Co 16
  await panelCard(page, 'Table Co 16').waitFor()
  assert.equal(new URL(page.url()).searchParams.get('lead'), 'v'.repeat(24), 'the opened lead is in the address')
  await page.reload({ waitUntil: 'networkidle' })
  await panelCard(page, 'Table Co 16').waitFor({ timeout: 15000 })
  await closePanel(page)
  assert.equal(new URL(page.url()).searchParams.get('lead'), null, 'closing the lead takes it out of the address')
  // Narrow the list and review in the displayed order. Escape returns to the active result.
  const filter = page.getByRole('searchbox', { name: 'Search this list' })
  await filter.fill('Table Co 1')
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="leads-row"]').length === 8)
  await trows.first().getByTestId('open-lead').click()
  const next = page.getByRole('button', { name: 'Next lead' })
  const prev = page.getByRole('button', { name: 'Previous lead' })
  assert.equal(await prev.isDisabled(), true)
  await next.click()
  await panelCard(page, 'Table Co 15').waitFor()
  await prev.click()
  await panelCard(page, 'Table Co 16').waitFor()
  await page.keyboard.press('Escape')
  await page.getByTestId('lead-panel').waitFor({ state: 'detached' })
  assert.equal(new URL(page.url()).searchParams.get('lead'), null)
  assert.equal(await filter.inputValue(), 'Table Co 1')
  assert.equal(await trows.first().getByTestId('open-lead').evaluate(el => el === document.activeElement), true)
  const ctx390b = await b.newContext({ viewport: { width: 390, height: 844 } })
  await ctx390b.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx390b.route('**/*', routeApi)
  await ctx390b.route(tblMatch, tblRoute)
  const p390b = await ctx390b.newPage()
  await p390b.goto(LEADS_URL, { waitUntil: 'networkidle' })
  await p390b.getByTestId('leads-table').waitFor()
  assert.equal(await p390b.evaluate(() => document.documentElement.scrollWidth <= 390), true, 'at 390px the page never widens; the table scrolls inside')
  if (process.env.SHOTS) { await p390b.getByTestId('leads-table').scrollIntoViewIfNeeded(); await p390b.screenshot({ path: path.join(process.env.SHOTS, 'leads-table-390.png') }) }
  // A search with only one published channel opens on that research result.
  const site = 'clinic.example', contactUrl = 'https://' + site + '/contact'
  // Anonymized founder-search wording recorded in discover-posting-validity.test.ts.
  const research = lead('d'.repeat(24), 'Northwind', {
    signal: 'Northwind is hiring a GTM Account Executive for KYC Solutions',
    source_kind: 'discover', company_domain: site, source_url: contactUrl, event_date: null,
    enrichments: [
      { ...row('domain_check', site + '|identity_checked'), source_url: contactUrl },
      { ...row('company_phone', '(905) 555-0100'), label: 'Company main line', source_url: contactUrl, source_date: new Date().toISOString().slice(0, 10) },
    ],
  })
  const withResearch = [research, lead('c'.repeat(24), 'Another Clinic')]
  await p390b.route(tblMatch, route => route.fulfill({ json: { job_id: JOB, status: 'done', hidden_count: 0, leads: withResearch } }))
  await p390b.reload({ waitUntil: 'networkidle' })
  await p390b.getByTestId('tab-research').waitFor()
  assert.equal(await p390b.getByTestId('tab-research').getAttribute('aria-selected'), 'true')
  assert.equal(await rowsOf(p390b).count(), 1)
  await rowsOf(p390b).first().getByTestId('open-lead').click()
  const detail = p390b.getByTestId('research-details')
  await detail.getByTestId('company-phone').waitFor()
  assert.equal(await detail.getByRole('button', { name: 'Reject', exact: true }).count(), 1)
  assert.equal(await p390b.evaluate(() => document.documentElement.scrollWidth <= 390), true)
  const beforeReject = quarantineCalls.length
  await detail.getByRole('button', { name: 'Reject', exact: true }).click()
  await detail.getByRole('button', { name: 'Not useful', exact: true }).click()
  await detail.getByRole('button', { name: 'Confirm reject' }).click()
  await p390b.getByTestId('card-result').waitFor()
  await closePanel(p390b)
  await Promise.all([
    p390b.waitForResponse(response => response.url().endsWith(`/api/leads/${research.id}/quarantine`) && response.request().method() === 'DELETE'),
    p390b.getByTestId('card-result').getByRole('button', { name: 'Undo' }).click(),
  ])
  assert.deepEqual(quarantineCalls.slice(beforeReject), [
    { method: 'POST', lead: research.id, body: { reason: 'Rejected: Not useful', feedback_reason: 'not_useful' } },
    { method: 'DELETE', lead: research.id, body: {} },
  ])
  await p390b.getByTestId('tab-research').waitFor()
  await p390b.getByTestId('tab-research').click()
  await p390b.getByTestId('select-lead').check()
  await p390b.getByTestId('bulk-reject').click()
  await p390b.getByLabel('Reason for rejection').selectOption({ label: 'Wrong industry' })
  await Promise.all([
    p390b.waitForResponse(response => response.url().endsWith(`/api/leads/${research.id}/quarantine`) && response.request().method() === 'POST'),
    p390b.getByTestId('bulk-reject-confirm').click(),
  ])
  assert.deepEqual(quarantineCalls.at(-1), { method: 'POST', lead: research.id, body: { reason: 'Rejected: Wrong industry', feedback_reason: 'wrong_industry' } })
  await p390b.waitForFunction(() => document.querySelector('[data-testid=bulk-result]')?.textContent?.includes('Rejected 1 of 1.'))
  assert.equal(await p390b.getByTestId('tab-research').getAttribute('aria-selected'), 'true')
  assert.equal(await rowsOf(p390b).count(), 0)
  await p390b.getByTestId('tab-rejected').click()
  await rowOf(p390b, 'Northwind').getByTestId('open-lead').click()
  await Promise.all([
    p390b.waitForResponse(response => response.url().endsWith(`/api/leads/${research.id}/quarantine`) && response.request().method() === 'DELETE'),
    p390b.getByTestId('lead-panel').getByRole('button', { name: 'Undo', exact: true }).click(),
  ])
  await closePanel(p390b)
  await p390b.getByTestId('tab-research').waitFor()
  await p390b.getByTestId('tab-research').click()
  await rowOf(p390b, 'Northwind').waitFor()
  assert.equal(await p390b.getByTestId('bulk-row-result').count(), 0, 'Undo must not leave a Rejected note on the restored research lead')
  await p390b.getByTestId('tab-review').click()
  await rowOf(p390b, 'Another Clinic').waitFor()
  assert.equal(await rowsOf(p390b).count(), 1)
  await ctx390b.close()
  console.log('lead cards UI check passed:', writes.join(', '))
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
