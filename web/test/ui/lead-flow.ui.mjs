// Production UI using a throwaway session, a network-fenced server and browser API fixtures.
// Open a lead in the panel, create one editable draft, reject another lead, and undo the rejection.
// Run from web after npm run build: node test/ui/lead-flow.ui.mjs (SHOTS=<dir> saves screenshots).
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-leadflow-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const JOB = 'b'.repeat(24)
const ICP = { summary: 'Growing dental practices', who: ['Practice owner'], industries: ['Dental'], sizes: [], where: ['Ohio'], signals: ['new location'], exclude: [] }
// Match the stored crawl evidence required to display a named buyer.
const companySite = (domain, person, profile) => [
  { connector: 'sitecrawl', kind: 'domain', value: `${domain}|evidence_own_domain`, label: 'domain-basis-v1:evidence_own_domain', source_url: `https://${domain}/news` },
  { connector: 'sitecrawl', kind: 'person', value: person, label: `sitecrawl-profile-v1: https://www.linkedin.com/in/${profile}`, source_url: `https://${domain}/team/${profile}`, retrieved_at: Math.floor(Date.now() / 1000) },
]
const lead = (id, company, over = {}) => {
  const source = `https://www.daytondailynews.example/${id.slice(0, 4)}`
  const contact_context = over.contact ? { excerpt: `For business inquiries, email ${over.contact}`, source_url: source } : null
  return { id, name: '', company, contact: null, signal: `${company} opened a second office`, source_url: source, contact_context, score: 70, evidence_excerpt: `${company} opened a second office`, event_date: '2026-10-12', date_status: 'verified', confidence: 90, review_reason: null, company_domain: null, human_confirmed_at: null, human_confirmed_from: null, fit: 4, intent: 4, action: 3, why: `${company} just opened a second Ohio office and is hiring front-desk staff. More detail follows here.`, signals: null, icp_match: null, enrichments: [], events: [], ...over }
}
const A = 'a'.repeat(24), C = 'c'.repeat(24), M = 'd'.repeat(24)
const LEADS = [
  lead(A, 'Bright Dental', { contact: 'hello@brightdental.example', enrichments: companySite('brightdental.example', 'Dana Smith, Practice owner', 'dana-smith-example') }),
  lead(M, 'Maple Family Dentistry', { contact: 'office@mapledental.example', enrichments: companySite('mapledental.example', 'Sam Ortiz, Office manager', 'sam-ortiz-example') }),
  lead(C, 'Lakeside Smiles'),
]
const writes = []; const drafts = []
const DRAFT = { id: 'f'.repeat(24), to_email: LEADS[0].contact, subject: 'A note for Bright Dental', body: 'Hello, would a short call about scheduling be useful?', status: 'draft', error: null, created_at: 1, sent_at: null }
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } })
await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
await ctx.route('**/*', async route => {
  const req = route.request(); const u = new URL(req.url()); const m = req.method(); const p = u.pathname
  if (u.origin !== base) return route.abort()
  if (!p.startsWith('/api/')) return route.continue()
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  // /api/track records the page's funnel step (search viewed), not a lead write.
  if (m !== 'GET' && p !== '/api/track') writes.push({ m, p, body: req.postData() ? JSON.parse(req.postData()) : null })
  if (p === '/api/scan/status') return json({ status: 'done', lead_count: LEADS.length, icp: ICP, icp_source: 'user', attempts: 1, max_attempts: 3, query: 'Dental practice owners in Ohio opening a new location', quality: { candidates: 5, passed: 3, needs_review: 0, dropped: 2, drop_reasons: { stale: 2 } } })
  if (p === '/api/leads') return json({ job_id: JOB, status: 'done', hidden_count: 0, leads: LEADS })
  if (p === '/api/scan/jobs') return json({ jobs: [] })
  if (p === '/api/settings/profile') return json({ sells: 'Dental scheduling software' })
  if (p === '/api/leads/play-research') return json({ research: [] })
  if (p === '/api/monitors') return json({ monitors: [] })
  if (p === `/api/campaigns/${JOB}`) return json({ job: { id: JOB }, leads: [], messages: drafts })
  if (p === '/api/outreach/sequences') return json({ sequences: [] })
  if (p === '/api/outreach/settings') return json({ sender: null, gmail: null, mailbox: null })
  if (p === '/api/outreach' && m === 'GET') return json({ messages: drafts, autopilot_available: false })
  if (p === '/api/outreach' && m === 'POST') {
    drafts.push({ ...DRAFT, lead_id: JSON.parse(req.postData()).lead_id })
    return json({ id: DRAFT.id }, 201)
  }
  if (/^\/api\/leads\/[a-f0-9]{24}\/quarantine$/.test(p)) return json({ quarantined: m === 'POST' })
  return json({}, 404)
})
const page = await ctx.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
const shot = async name => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }) }
const rows = page.getByTestId('leads-row')
const panel = page.getByTestId('lead-panel')
const open = async company => {
  await rows.filter({ hasText: company }).getByTestId('open-lead').click()
  const card = panel.getByTestId('lead-card').filter({ hasText: company })
  await card.waitFor()
  return card
}
const close = async () => {
  await panel.getByTestId('lead-panel-close').click()
  await panel.waitFor({ state: 'detached' })
}
const tab = t => page.getByTestId(`tab-${t}`)
const checkRows = async (filter, ids) => {
  assert.equal(await tab(filter).getAttribute('aria-selected'), 'true', filter)
  assert.deepEqual((await rows.evaluateAll(rs => rs.map(r => r.dataset.leadId))).sort(), ids.slice().sort(), filter)
}
const leadsUrl = `${base}/app/leads?job_id=${JOB}&passive=1`
const write = card => card.getByRole('button', { name: 'Write a message', exact: true })
async function checkFlow() {
  await page.goto(leadsUrl, { waitUntil: 'networkidle' })
  await rows.first().waitFor({ timeout: 15000 })
  // The tabs now label filters. Verify counts and membership against the actual rows.
  await checkRows('review', [A, M, C])
  assert.deepEqual(await page.getByTestId('lead-tabs').getByRole('tab').allTextContents(), ['To decide 3', 'Approved 0', 'Rejected 0'])
  if (process.env.BEFORE_ONLY) {
    await rows.first().scrollIntoViewIfNeeded(); await shot('before')
    return
  }
  for (const filter of ['approved', 'rejected']) {
    await tab(filter).click()
    await checkRows(filter, [])
  }
  await tab('review').click()
  const held = await open('Lakeside Smiles')
  assert.equal(await write(held).count(), 0)
  assert.match(await held.getByTestId('approve-hold').innerText(), /No published email address to draft to yet/)
  await close()
  const bright = await open('Bright Dental')
  const t = await bright.textContent()
  assert.match(await bright.getByTestId('lead-person').innerText(), /Dana Smith\s*·\s*Practice owner/, 'contact name and role')
  assert.match(t, /hello@brightdental\.example/, 'published address')
  assert.match(await bright.getByTestId('contact-person-route').innerText(), /shared company inbox/)
  assert.equal(await bright.getByRole('link', { name: 'Email source', exact: true }).getAttribute('href'), LEADS[0].source_url)
  assert.match(t, /Bright Dental just opened a second Ohio office and is hiring front-desk staff\./); assert.doesNotMatch(t, /More detail follows/, 'one line of why')
  assert.match(t, /daytondailynews\.example\s*·\s*claimed event date 12 Oct 2026/, 'source and date')
  assert.equal(await write(bright).isEnabled(), true)
  assert.equal(await bright.getByRole('button', { name: 'Reject' }).isEnabled(), true)
  const visibleText = await page.locator('main').innerText()
  for (const caveat of [/approving a card makes a draft/i, /Kept with its evidence/, /Reject this lead\?/, /To approve:/, /Cards shown below/]) assert.doesNotMatch(visibleText, caveat, `no caveat paragraph on screen: ${caveat}`)
  await shot('after')
  assert.deepEqual(writes, [], 'opening, filtering and reading leads does not write')

  // Write a message opens the draft in Outreach, scoped to this scan. No mailbox is connected.
  await write(bright).click()
  await page.waitForURL(u => u.pathname === '/app/outreach' && u.searchParams.get('job_id') === JOB && u.searchParams.get('message_id') === DRAFT.id)
  for (const [name, value] of [['Subject', DRAFT.subject], ['Message', DRAFT.body]]) {
    const field = page.getByRole('textbox', { name, exact: true })
    assert.equal(await field.inputValue(), value)
    assert.equal(await field.isEditable(), true)
  }
  await page.getByText(/^No mailbox is connected/).waitFor()
  assert.equal(await page.getByText(`To ${DRAFT.to_email}`, { exact: true }).isVisible(), true)
  await shot('after-approve')
  await page.getByRole('link', { name: 'Back to its leads', exact: true }).click()
  await page.waitForURL(u => u.pathname === '/app/leads' && u.searchParams.get('job_id') === JOB, { waitUntil: 'networkidle' })
  // #2611: writing and opening the draft did not approve the lead; its email is approved in Outreach, on its own click.
  await checkRows('review', [A, M, C])
  const written = await open('Bright Dental')
  assert.match(await written.textContent(), /Bright Dental Draft written/)
  assert.doesNotMatch(await written.textContent(), /Approved/)
  await close()
  await tab('approved').click()
  await checkRows('approved', [])
  await tab('review').click()

  // Reject with a reason. Check the row moved to Rejected and the result's Undo restores it.
  const maple = await open('Maple Family Dentistry')
  await maple.getByRole('button', { name: 'Reject' }).click()
  await maple.getByTestId('reject-reason').getByRole('button', { name: 'Not useful' }).click()
  await maple.getByRole('button', { name: 'Confirm reject' }).click()
  const result = page.getByTestId('card-result')
  await result.waitFor()
  await close()
  assert.equal(await result.getAttribute('data-kind'), 'rejected')
  assert.match(await result.innerText(), /Maple Family Dentistry \(Not useful\) left the list\./)
  await checkRows('review', [A, C])
  await tab('rejected').click()
  await checkRows('rejected', [M])
  await shot('after-reject')
  await tab('review').click()
  await result.getByRole('button', { name: 'Undo' }).click()
  await result.waitFor({ state: 'detached' })
  await checkRows('review', [A, M, C])
  await tab('rejected').click()
  await checkRows('rejected', [])

  // At 390px the actions stack under the identity: a long company name, its email and the role warning get the card's width.
  const L = 'e'.repeat(24), LONG = 'Northern Kentucky Pediatric & Family Dental Associates of Greater Cincinnati'
  LEADS.push(lead(L, LONG, { contact: 'frontdesk.scheduling@northernkentuckypediatricdental.example', enrichments: companySite('northernkentuckypediatricdental.example', 'Alexandra Montgomery-Whitfield, Practice owner and clinical director', 'alexandra-montgomery-whitfield-example') }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload({ waitUntil: 'networkidle' })
  await checkRows('review', [A, M, C, L])
  const long = await open(LONG)
  const box = await long.boundingBox(), text = await long.locator('.min-w-0.break-words').boundingBox()
  const acts = await long.getByTestId('card-actions').boundingBox()
  assert.ok(text.width >= box.width - 60, `identity column uses the card width at 390px (${Math.round(text.width)} of ${Math.round(box.width)})`)
  assert.ok(acts.y >= text.y + text.height - 1, 'Draft and reject sit below the identity and contact')
  assert.doesNotMatch(await long.getByTestId('contact-status').innerText(), /current role not verified|Role as listed/, 'PM #1540: no hedge copy on the card')
  for (const name of ['Write a message', 'Reject']) { const btn = long.getByRole('button', { name }); assert.equal(await btn.isVisible(), true); const bb = await btn.boundingBox(); assert.ok(bb.x >= box.x && bb.x + bb.width <= box.x + box.width, `${name} fits inside the card`) }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal scroll')
  if (process.env.SHOTS) { await long.scrollIntoViewIfNeeded(); await long.screenshot({ path: path.join(process.env.SHOTS, 'after-390-long.png') }) }
  await page.setViewportSize({ width: 1280, height: 900 })
  await close()
  const desktop = await open('Maple Family Dentistry')
  const dbox = await desktop.getByTestId('card-actions').boundingBox(), didb = await desktop.locator('.min-w-0.break-words').boundingBox()
  assert.ok(Math.abs(dbox.y - didb.y) < 30, 'desktop keeps the actions beside the identity')
  assert.deepEqual(errors, [], 'the lead and outreach pages rendered without runtime errors')
  assert.deepEqual(writes.map(w => [w.m, w.p, w.body]), [
    ['POST', '/api/outreach', { lead_id: A }],
    ['POST', `/api/leads/${M}/quarantine`, { reason: 'Rejected: Not useful', feedback_reason: 'not_useful' }],
    ['DELETE', `/api/leads/${M}/quarantine`, {}],
  ], 'only the existing draft and quarantine actions are written')
  console.log('lead flow UI check passed: review details, create an editable draft, reject and undo, phone and desktop layouts')
}
try {
  await checkFlow()
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
