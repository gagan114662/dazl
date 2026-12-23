// Rendered check for #1711 item 7: "Ready leads list (/app/leads/checked?why=ready) links rows to the whole scan, not the
// lead." On dazl.ai the row's link carried ?lead=, yet following it inside the app opened only the scan: the Leads page read
// the lead from the address before the router had written the new one. Loading the same address directly did open it.
// NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/ready-lead-link-1711.ui.mjs   (SHOTS=<dir> saves screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts, and EVERY /api/* call answered in the
// browser. It clicks a ready row at 1280 px and at the 389 px phone width #1711 was reported at, and checks that the lead's
// details open beside the list with the lead in the address. Each case is photographed before it is checked.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-ready-link-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const JOB = '9d4a1c2e7b3f5a6d8c0e1f2a'
const ICP = { summary: 'Growing dental practices', who: ['Practice owner'], industries: ['Dental'], sizes: [], where: ['Ohio'], signals: ['new location'], exclude: [] }
const lead = (id, company) => ({ id, name: '', company, contact: null, signal: `${company} opened a second office`, source_url: `https://www.news.example/${id.slice(0, 4)}`, score: 70, evidence_excerpt: `${company} opened a second office`, event_date: '2026-11-13', date_status: 'unverified', confidence: 80, review_reason: null, company_domain: null, human_confirmed_at: null, human_confirmed_from: null, fit: 4, intent: 3, action: 3, why: `${company} is a two-location practice that matches your dental owner profile.`, signals: null, icp_match: null, enrichments: [], events: [] })
// The ready lead is not the first row, so an opened scan with no lead chosen cannot pass for the lead being opened.
const LEADS = [lead('5c1e0b7a9f2d4e6a8b3c1d0e', 'Lakeside Smiles'), lead('3b7d2e9c1a4f6085d2c7e1b4', 'Northgate Dental'), lead('7e2f1a3b5c6d8e9f0a1b2c3d', 'Old Town Dental')]
const READY_LEAD = LEADS[1]
// GET /api/home/ready's shape (lib/outreach/home-ready.ts): one ready company, as on dazl.ai where the bug was seen.
const HOME_READY = { window_days: 30, capped: false, judged: 1, ready: 1, leads_checked: 3, leads_in_window: 3, scans_checked: 1, scans_in_window: 1, scans: [{ job_id: JOB, ready: 1 }], held: [],
  companies: [{ lead_id: READY_LEAD.id, company: READY_LEAD.company, job_id: JOB, ready: true, reason: '', details: { signal: READY_LEAD.signal, event_date: '2026-11-13', day_verified: false, contact_name: null, contact_title: null, email: null } }] }

const failures = []
const check = (ok, label) => { if (ok) console.log(`PASS ${label}`); else { console.log(`FAIL ${label}`); failures.push(label) } }
const b = await chromium.launch()
async function run(label, viewport, extra) {
  const ctx = await b.newContext({ viewport, ...extra })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method()
    if (u.origin !== base) return route.abort()
    if (!u.pathname.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (m === 'POST' && u.pathname === '/api/track') return route.fulfill({ status: 204 })
    if (u.pathname === '/api/home/ready') return json(HOME_READY)
    if (u.pathname === '/api/scan/status') return json({ job_id: JOB, status: 'done', lead_count: LEADS.length, icp: ICP, icp_source: 'user', attempts: 1, max_attempts: 3, query: 'Dental practice owners in Ohio opening a new location' })
    if (u.pathname === '/api/leads') return json({ job_id: JOB, status: 'done', hidden_count: 0, leads: LEADS })
    if (u.pathname === '/api/scan/jobs') return json({ jobs: [] })
    if (u.pathname === '/api/settings/profile') return json({ sells: 'Practice management software' })
    if (u.pathname === '/api/monitors') return json({ monitors: [] })
    if (u.pathname === `/api/campaigns/${JOB}`) return json({ job: { id: JOB }, leads: [], messages: [] })
    if (u.pathname === '/api/enrich/held') return json({ held: [] })
    return json({}, 404)
  })
  const page = await ctx.newPage()
  try {
    await page.goto(`${base}/app/leads/checked?why=ready`, { waitUntil: 'networkidle' })
    const link = page.getByTestId('checked-row').getByRole('link', { name: READY_LEAD.company })
    await link.waitFor({ timeout: 20000 })
    await link.click()
    await page.waitForURL(u => u.pathname === '/app/leads', { timeout: 15000 })
    await page.getByTestId('leads-row').first().waitFor({ timeout: 20000 })
    const panel = page.getByTestId('lead-panel')
    await panel.waitFor({ timeout: 5000 }).catch(() => {})
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${label}.png`) })
    check(await panel.count() === 1, `${label}: the ready lead's details open beside the list`)
    check(await panel.getByTestId('lead-card').filter({ hasText: READY_LEAD.company }).count() === 1, `${label}: the opened details are the ready lead's, ${READY_LEAD.company}`)
    const address = new URL(page.url())
    check(address.searchParams.get('job_id') === JOB && address.searchParams.get('lead') === READY_LEAD.id, `${label}: the address names the scan and the lead (${address.search})`)
    if (extra.isMobile) check(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 0, `${label}: no horizontal overflow`)
  } finally { await ctx.close() }
}
try {
  await run('desktop-ready-lead-link', { width: 1280, height: 900 }, {})
  await run('phone-ready-lead-link', { width: 389, height: 844 }, { isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
if (failures.length) { console.log(`ready lead link UI check FAILED: ${failures.length} expectation(s)`); process.exit(1) }
console.log('ready lead link UI check passed: desktop and phone: a ready row opens its own lead, not only its scan')
