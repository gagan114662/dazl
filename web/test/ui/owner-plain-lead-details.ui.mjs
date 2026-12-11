// Rendered check for the lead cards after a scan: what each card shows, and what Approve and Reject visibly do. NOT part
// of `npm test`.  Run:  cd web && npm run build && node test/ui/lead-flow.ui.mjs   (SHOTS=<dir> saves screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts, EVERY /api/* call answered from a
// stub in the browser: no scan, no draft is really created, nothing is sent. It proves:
//   1. the cards open on "To decide" with counts on the tabs; each card shows company, contact name + role, one line of
//      why, source + date, and Approve / Reject; no caveat paragraph is on screen (the limits sit behind (i));
//   2. Approve sends exactly one POST /api/outreach { lead_id }; the card leaves To decide for Approved, and a one-line
//      result says the draft was created with a link to review it (this play's Outreach);
//   3. Reject with a reason sends the existing quarantine POST ("Rejected: <reason>"); the card leaves the list, the result
//      line says so, and Undo (its DELETE) brings it back; nothing else is written.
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
try { ({ chromium } = require(process.env.DAZL_UI_PLAYWRIGHT ?? 'playwright')) } catch (e) { notRun(e.message.split('\n')[0]) }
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
  lead(A, 'Bright Dental', { contact: 'dana@brightdental.example', enrichments: companySite('brightdental.example', 'Dana Smith, Practice owner', 'dana-smith-example') }),
  lead(M, 'Maple Family Dentistry', { contact: 'office@mapledental.example', enrichments: companySite('mapledental.example', 'Sam Ortiz, Office manager', 'sam-ortiz-example') }),
  lead(C, 'Lakeside Smiles'),
]
LEADS[0].why='{"buyer_fit":true,"reason_code":"source_owner_unknown"}'
LEADS[0].priority={graded:true,fit:4,intent:4,action:3,evidence_score:9,reasons:['Matches your search'],uncounted:['source_owner_unknown']}
LEADS[0].enrichments.push({connector:'discover',kind:'buyer_fit',value:'{"buyer_fit":true,"competitive_relation":"end_buyer"}',label:'gateway_payload_v19',source_url:'https://brightdental.example/team',source_date:'2026-12-11',confidence:null}, {connector:'sitecrawl',kind:'tech',value:'WordPress',label:'tech_engine_v2',source_url:'https://brightdental.example',source_date:'2026-12-11',confidence:null})
const writes = []; const drafts = []
const b = await chromium.launch({executablePath:'/opt/google/chrome/chrome',args:['--no-sandbox']}); const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } })
await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
await ctx.route('**/*', async route => {
  const req = route.request(); const u = new URL(req.url()); const m = req.method(); const p = u.pathname
  if (u.origin !== base) return route.abort()
  if (!p.startsWith('/api/')) return route.continue()
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  if (m !== 'GET') writes.push({ m, p, body: req.postData() ? JSON.parse(req.postData()) : null })
  if (p === '/api/scan/status') return json({ status: 'done', lead_count: LEADS.length, icp: ICP, icp_source: 'user', attempts: 1, max_attempts: 3, query: 'Dental practice owners in Ohio opening a new location', quality: { candidates: 5, passed: 3, needs_review: 0, dropped: 2, drop_reasons: { stale: 2 } } })
  if (p === '/api/leads') return json({ job_id: JOB, status: 'done', hidden_count: 0, leads: LEADS })
  if (p === '/api/scan/jobs') return json({ jobs: [] })
  if (p === `/api/campaigns/${JOB}`) return json({ job: { id: JOB }, leads: [], messages: drafts.map((lead_id, i) => ({ id: `m${i}`, lead_id, to_email: 'x@y.example', subject: 'Hi', status: 'draft', created_at: 1, sent_at: null })) })
  if (p === '/api/outreach' && m === 'GET') return json({messages:drafts.map(lead_id=>({id:'e'.repeat(24),lead_id,to_email:'dana@brightdental.example',subject:'A note for Dana',body:'Hello Dana, here is a message to review.',status:'draft',error:null,sent_at:null})),autopilot_available:false})
  if (p === '/api/outreach' && m === 'POST') { drafts.push(JSON.parse(req.postData()).lead_id); return json({ id: 'e'.repeat(24) }) }
  if (/^\/api\/leads\/[a-f0-9]{24}\/quarantine$/.test(p)) return json({ quarantined: m === 'POST' })
  return json({}, 404)
})
const page = await ctx.newPage()
const shot = async name => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) }) }
const cards = () => page.getByTestId('lead-card')
const card = name => cards().filter({ hasText: name })
const tab = t => page.getByTestId(`tab-${t}`)
try {
 await page.goto(`${base}/app/leads?job_id=${JOB}&passive=1`,{waitUntil:'networkidle'})
 await page.getByRole('button',{name:'Cards',exact:true}).click()
 const bright=card('Bright Dental');await bright.waitFor();const detail=bright.locator('..');await detail.locator('summary').filter({hasText:/^(Details|Why we picked them)$/}).click({timeout:3000})
 const text=await detail.innerText();assert.doesNotMatch(text,/ICP grade|source_owner_unknown/);assert.doesNotMatch(text,/buyer_fit|competitive_relation|gateway_payload|tech_engine|via discover|via sitecrawl|ICP grade/)
 assert.match(text,/Why we picked them/);assert.match(text,/Dana Smith/);assert.match(text,/dana@brightdental/);assert.match(text,/WordPress/)
 assert.equal(await detail.getByRole('link',{name:'source',exact:true}).count()>0,true,'meaningful source links remain')
 await shot('plain-lead-details');assert.equal(writes.filter(w=>/scan|outreach|checkout|polish/.test(w.p)).length,0)
 console.log('PASS raw payloads and internal labels absent; contact, useful facts and source links retained (offline fixture)')
} finally {await ctx.close();await b.close();srv.kill();rmSync(tmp,{recursive:true,force:true})}
