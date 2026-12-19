// #1037: every lead row names the person to contact (name and title, links in its panel), or "No buyer named yet",
// on Leads. (The first-play cards on Home went with the first-run screen, GetFoolish/dazl-qa#6.) NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/lead-person.ui.mjs   (SHOTS=<dir> saves desktop + mobile screenshots)
// Production build, throwaway database, server under test/helpers/net-fence.ts, EVERY /api/* call stubbed in the
// browser (invented companies and people): no site is fetched, no search or model call is made, nothing is sent. It proves:
//   1. Leads: the row names the same buyer as its panel. The panel shows the company page and any LinkedIn it
//      listed, without opening Details. Neither a former title nor a search result alone names a buyer.
//   2. Held rows show a separately cited discovery contact with its basis, or explain why nobody is named.
//   3. the lines fit at 390px (no element past the screen edge).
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
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-person-')); const DB = path.join(tmp, 'app.db'); const db = new Database(DB)
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, business_name TEXT, sells TEXT, website TEXT, password_hash TEXT NOT NULL, salt TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), email_verified_at INTEGER); CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch()), expires_at INTEGER NOT NULL);`)
db.prepare("INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES ('u1','s@example.test','x','y',1)").run()
const token = randomBytes(32).toString('hex'); db.prepare('INSERT INTO sessions (id,user_id,expires_at) VALUES (?,?,?)').run(createHash('sha256').update(token).digest('hex'), 'u1', Math.floor(Date.now() / 1000) + 3600); db.close()
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
// A file:// URL for --import (a bare Windows path is rejected by node's ESM loader).
const fence = pathToFileURL(path.join(dir, 'test/helpers/net-fence.ts')).href
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${fence}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const J = 'f'.repeat(24)
const READ = { source: 'https://www.dazl.ai/', sells: 'Signal-based prospecting for small B2B teams',
  icp: { summary: 'B2B SaaS teams hiring their first sellers', who: ['Head of Sales', 'Founder'], industries: ['B2B SaaS'], where: ['London, UK'], sizes: ['1-50 employees'], signals: ['Hiring an SDR or AE'], exclude: ['Enterprises'] } }
// A search result is stored with what tied it to the company beyond its name (lib/people/company-tie.ts); `label` overrides it.
const TIED = 'public search result (profile title), not verified as current staff; company confirmed beyond its name: the result names its website'
const ppl = (connector, value, url, label) => ({ connector, kind: 'person', value, label: label !== undefined ? label : connector === 'search:people' ? TIED : null, source_url: url, source_date: '2026-11-08', confidence: null })
const lead = (id, company, enrichments, o = {}) => ({ id, name: '', company, contact: null, signal: `${company} is hiring its first SDR`, source_url: `https://boards.example/${id.slice(0, 4)}`, score: 70, evidence_excerpt: `${company} is hiring its first SDR`, event_date: '2026-11-02', date_status: 'verified', published_at: null, confidence: 90, review_reason: null, company_domain: null, human_confirmed_at: null, fit: 5, intent: 4, action: 3, why: `${company} posted its first SDR role this month.`, signals: null, icp_match: null, enrichments, events: [], ...o })
const websiteCheck = domain => ({ connector: 'sitecrawl', kind: 'domain_check', value: `${domain}|identity_checked`, label: null, source_url: `https://${domain}/`, source_date: '2026-11-08', confidence: null })
// The company page supplies the name, title and any profile. A homepage identity check
// also allows a freshly listed contact with no LinkedIn, without inventing a link.
const sitePerson = (domain, person, profile) => {
  const basis = profile ? 'evidence_own_domain' : 'name_probe'
  return [
    { ...websiteCheck(domain), kind: 'domain', value: domain + '|' + basis, label: 'domain-basis-v1:' + basis },
    websiteCheck(domain),
    { ...ppl('sitecrawl', person, 'https://' + domain + '/team', profile ? 'sitecrawl-profile-v1: ' + profile : null), retrieved_at: Math.floor(Date.now() / 1000) },
  ]
}
const LEADS = [
  lead('1'.repeat(24), 'Northwind Labs', sitePerson('northwind.example', 'Maya Chen, Head of Sales', 'https://uk.linkedin.com/in/maya-chen-nw'), { company_domain: 'northwind.example' }),
  lead('2'.repeat(24), 'Kitebase', sitePerson('kitebase.example', 'Omar Haddad, Co-founder'), { company_domain: 'kitebase.example' }),
  lead('3'.repeat(24), 'Harbor Analytics', []),
  lead('4'.repeat(24), 'Gramercy Cloud', sitePerson('gramercy.example', 'Pat Lee, Former Head of Sales', 'https://www.linkedin.com/in/pat-lee-gc'), { company_domain: 'gramercy.example' }),
]
// A held lead with a public citation is a distinct case from a search hit or verified site listing.
const HELD = [
  lead('5'.repeat(24), 'Pagewake', [
    ppl('discover', 'Marta Solberg, Regional Sales Director', 'https://pagewake.example/team'),
    { ...ppl('discover', 'https://www.linkedin.com/in/marta-solberg-test', 'https://pagewake.example/team'), kind: 'linkedin' },
    websiteCheck('pagewake.example'),
  ], { source_kind: 'discover', company_domain: 'pagewake.example', review_reason: 'quote_unconfirmed' }),
  lead('c'.repeat(24), 'Edgecross', [ppl('search:people', 'Jean Dune, Head of Sales', 'https://www.linkedin.com/in/jean-dune-test')], { review_reason: 'quote_unconfirmed' }),
  lead('6'.repeat(24), 'Corvane', [], { company_domain: 'corvane.example', review_reason: 'blocked_by_site' }),
  // someone else's customer: the company itself is in doubt, so its row names nobody (no line at all), even with a person stored
  lead('7'.repeat(24), 'Meshgate', [ppl('search:people', 'Anders Smed, Head of Sales', 'https://www.linkedin.com/in/anders-smed-test'), websiteCheck('meshgate.example')], { company_domain: 'meshgate.example', review_reason: 'counterparty_signal' }),
  // no company (a person row, e.g. an imported commenter): no line either
  lead('8'.repeat(24), '', [ppl('search:people', 'Anders Smed, Head of Sales', 'https://www.linkedin.com/in/anders-smed-test')], { review_reason: 'quote_unconfirmed', name: 'Nobody Corp Person' }),
  // held when a free scan ran out of budget (its company may never have been checked): no line, even with a person stored
  lead('a'.repeat(24), 'Suds Ledger POS', [ppl('search:people', 'Anya Braun, Head of Sales', 'https://www.linkedin.com/in/anya-braun-test')], { review_reason: 'trial_budget_reached' }),
  // a result stored by the company NAME alone (before the tie rule): it may be another business, so the row names nobody
  lead('b'.repeat(24), 'Voxline', [ppl('search:people', 'Evan Other, Head of Sales', 'https://www.linkedin.com/in/evan-other-test', 'public search result (profile title), not verified as current staff')], { review_reason: 'quote_unconfirmed' }),
  // rejected by the user: no line
  lead('9'.repeat(24), 'Tracewell', [], { review_reason: 'quote_unconfirmed', quarantined_at: 1 }),
]
const f5lead = l => ({ id: l.id, company: l.company, name: null, signal: l.signal, source_url: l.source_url, event_date: l.event_date, published_at: null, fit_pct: 100, provisional: false })
const F5 = { target: 5, found: 4, verified: 4, enriching: false, next: { action: 'wider_search', label: 'Search wider' }, state: 'partial', finding_more: false, reason: null, message: '4 of 5 verified from the free sources. You can search wider.', leads: LEADS.map(f5lead), sources: [{ source: 'search:news', state: 'done', status: 'ok', note: null, candidates: 6, accepted: 4, review: 0, rejected: 2 }], failed_sources: [], can_continue: true }
const EXPECT = [
  { company: 'Northwind Labs', row: 'Maya Chen · Head of Sales', text: /^Maya Chen · Head of Sales · LinkedIn · Contact source \(verified current\)$/, profile: 'https://uk.linkedin.com/in/maya-chen-nw', source: 'https://northwind.example/team', shot: 'named' },
  { company: 'Kitebase', row: 'Omar Haddad · Co-founder', text: /^Omar Haddad · Co-founder · Contact source \(verified current\) No LinkedIn profile found$/, source: 'https://kitebase.example/team' },
  { company: 'Harbor Analytics', shot: 'none' },
  { company: 'Gramercy Cloud' },
]

const b = await chromium.launch()
const shotDir = process.env.SHOTS
async function context(width, height) {
  const ctx = await b.newContext({ viewport: { width, height } })
  await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
  const st = { profile: { business_name: '', sells: '', website: '', buyer: null }, polls: 0, writes: [] }
  await ctx.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method(); const p = u.pathname
    if (u.origin !== base) return route.abort()
    if (!p.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (m !== 'GET') st.writes.push(`${m} ${p}`)
    if (p === '/api/settings/profile' && m === 'POST') { st.profile = { ...st.profile, ...JSON.parse(req.postData()) }; return json({ ok: true }) }
    if (p === '/api/settings/profile') return json(st.profile)
    if (p === '/api/scan/status') { st.polls++; const done = st.polls >= 2; return json({ job_id: J, status: done ? 'done' : 'running', lead_count: 4, icp: READ.icp, icp_source: 'user', attempts: 1, max_attempts: 3, query: 'B2B SaaS teams hiring their first SDR', first5: done ? F5 : { ...F5, state: 'finding', finding_more: true, verified: 0, leads: [] } }) }
    if (p === '/api/leads') return json({ job_id: J, status: 'done', hidden_count: 0, leads: [...LEADS, ...HELD] })
    if (p === '/api/scan/jobs') return json({ jobs: [] })
    if (p === '/api/usage') return json({ plan: 'free', scans_used: 0, scan_limit: 10, has_key: true, trial: null })
    if (p === '/api/enrich/held') return json({ held: [] })
    return json({}, 404)
  })
  return { ctx, st }
}
const fitsAt = async (page, sel) => page.evaluate(s => [...document.querySelectorAll(s)].filter(n => n.getBoundingClientRect().right > window.innerWidth + 0.5).length, sel)

async function leadsPage(width, height, tag) {
  const { ctx, st } = await context(width, height); const page = await ctx.newPage()
  await page.goto(`${base}/app/leads?job_id=${J}&passive=1`, { waitUntil: 'networkidle' })
  const rows = page.getByTestId('leads-row')
  await rows.first().waitFor({ timeout: 20000 })
  assert.equal(await rows.count(), EXPECT.length)
  const panel = page.getByTestId('lead-panel')
  assert.equal(await panel.count(), 0)
  for (const e of EXPECT) {
    const row = rows.filter({ has: page.getByRole('button', { name: e.company, exact: true }) })
    const cell = row.getByRole('cell').nth(1)
    assert.equal(await cell.isVisible(), true, e.company)
    assert.equal((await cell.innerText()).trim(), e.row ?? 'No buyer named yet', e.company)
    await row.getByTestId('open-lead').click()
    const card = panel.getByTestId('lead-card').filter({ hasText: e.company })
    await card.waitFor({ timeout: 5000 })
    assert.equal(await row.getAttribute('aria-selected'), 'true')
    const line = card.getByTestId('lead-person')
    assert.equal(await line.isVisible(), true, e.company + ': the person line is visible without expanding details')
    assert.match((await line.innerText()).replace(/\s+/g, ' ').trim(), e.text ?? /^No buyer named yet/, e.company)
    if (e.source) assert.equal(await line.getByTestId('lead-person-source').getAttribute('href'), e.source)
    else assert.equal(await line.getAttribute('data-empty'), 'true')
    if (e.profile) assert.equal(await line.getByTestId('lead-person-linkedin').getAttribute('href'), e.profile)
    else assert.equal(await line.getByTestId('lead-person-linkedin').count(), 0)
    if (e.company === 'Gramercy Cloud') assert.doesNotMatch(await line.innerText(), /Pat Lee/, 'a former title is never the named person')
    assert.equal(await fitsAt(page, '[data-testid=lead-person], [data-testid=lead-person] *'), 0, e.company + ': person line fits at ' + width + 'px')
    if (shotDir && e.shot) await card.screenshot({ path: path.join(shotDir, `leads-card-${e.shot}-${tag}.png`) })
    await panel.getByTestId('lead-panel-close').click()
    await panel.waitFor({ state: 'detached', timeout: 5000 })
  }
  // Held rows: each names its person or says none yet, exactly once, with the same link and basis.
  const held = page.getByTestId('review-row'); assert.equal(await held.count(), HELD.length)
  const websiteLinks = held.getByTestId('review-company-website')
  assert.equal(await websiteLinks.count(), 1, 'only the checked website of the held company whose identity is not in doubt appears')
  assert.equal(await websiteLinks.getAttribute('href'), 'https://pagewake.example')
  { const vx = held.filter({ hasText: 'Voxline' }).getByTestId('lead-person'); assert.match((await vx.innerText()).trim(), /^No buyer named: a search found people at a company with this name, but nothing confirms it is this company, so none is shown/, 'a name-only search match is never the row\'s person, and the row says why'); assert.doesNotMatch(await held.filter({ hasText: 'Voxline' }).innerText(), /Evan Other/) }
  assert.equal(await held.filter({ hasText: 'Suds Ledger POS' }).getByTestId('lead-person').count(), 0, 'a budget-held row shows no person line')
  assert.equal(await held.getByTestId('lead-person').count(), 4, 'only the four searchable held company rows carry a line')
  const search = held.filter({ hasText: 'Edgecross' })
  assert.equal(await search.getByTestId('lead-person').innerText(), 'No buyer named yet')
  assert.doesNotMatch(await search.innerText(), /Jean Dune/, 'a profile search alone cannot name the buyer')
  assert.equal(await held.filter({ hasText: 'Nobody Corp Person' }).getByTestId('lead-person').count(), 0, 'a row with no company shows no person line')
  assert.equal(await held.filter({ hasText: 'Tracewell' }).getByTestId('lead-person').count(), 0, 'a rejected lead shows no person line')
  assert.equal(await held.filter({ hasText: 'Meshgate' }).getByTestId('lead-person').count(), 0, 'a hold that puts the company in doubt shows no person line')
  assert.doesNotMatch(await held.filter({ hasText: 'Meshgate' }).innerText(), /Anders Smed|No buyer named yet/)
  const pd = held.filter({ hasText: 'Pagewake' }).getByTestId('lead-person'); assert.equal(await pd.count(), 1)
  assert.equal((await pd.innerText()).replace(/\s+/g, ' ').trim(), 'Marta Solberg · Regional Sales Director · LinkedIn · Contact source (named on a public page, not verified as current)')
  assert.equal(await pd.getByTestId('lead-person-source').getAttribute('href'), 'https://pagewake.example/team')
  assert.equal(await pd.getByTestId('lead-person-linkedin').getAttribute('href'), 'https://www.linkedin.com/in/marta-solberg-test')
  const cs = held.filter({ hasText: 'Corvane' }).getByTestId('lead-person'); assert.equal(await cs.count(), 1)
  assert.equal((await cs.innerText()).trim(), 'No buyer named yet'); assert.equal(await cs.getAttribute('data-empty'), 'true')
  assert.equal(await held.getByTestId('lead-person-find').count(), 0, 'a held row offers no Find contact (it is not confirmed)')
  assert.equal(await fitsAt(page, '[data-testid=lead-person], [data-testid=lead-person] *'), 0, `person lines fit at ${width}px`)
  if (shotDir) await held.first().screenshot({ path: path.join(shotDir, `leads-held-named-${tag}.png`) })
  if (shotDir) await page.screenshot({ path: path.join(shotDir, `leads-page-${tag}.png`) })
  assert.deepEqual(st.writes, [], 'viewing the leads writes nothing')
  await ctx.close()
}

try {
  await leadsPage(1280, 1000, 'desktop')
  await leadsPage(390, 844, 'mobile')
  console.log('lead person UI check passed: Leads cards and held rows name the person (name · title · LinkedIn/source, with its basis) or say "No buyer named yet"; a former title is never named; lines fit at 390px')
} finally {
  await b.close(); srv.kill()
  setTimeout(() => { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* Windows may hold the db file a moment longer */ } }, 1500)
}
