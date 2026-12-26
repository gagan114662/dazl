// Approved typed first-search plan (#2552): signed-in Next, disposable SQLite, and no search worker or provider access.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { saveKey } from '../../lib/llm/key-store.ts'
import { createQueryJob, finishJob } from '../../lib/scan/store-db.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { ownSiteBuyerRows } from '../helpers/own-site-buyer.ts'
import { acceptedMailbox } from '../helpers/mailbox-evidence.ts'
import { loadPlaywright, startServer, newContext } from '../smoke/harness.mjs'

const { chromium } = loadPlaywright()
const owner = 'smoke-user'
const other = 'separate-workspace'
const offer = 'I sell design review software'
const query = 'WordPress product companies looking to grow'
const source = JSON.parse(readFileSync(new URL('../fixtures/lead-dates-2250/own-feed.json', import.meta.url))).post
const quote = `${source.company} has launched several AI tools for website builders`
const sourceUrl = new URL(source.url)
assert.ok(source.text.includes(quote))
const host = sourceUrl.hostname
const eventDay = sourceUrl.pathname.split('/').slice(1, 4).join('-')
const now = Math.floor(Date.now() / 1000)
const day = new Date(now * 1000).toISOString().slice(0, 10)
const server = await startServer({ env: { SCAN_MAX_CONCURRENT: '0' }, prepare(path) {
  const db = new Database(path)
  try {
    migrateAllSqlite(db)
    saveKey(db, owner, 'anthropic', 'synthetic-only', randomBytes(32))
    db.prepare("INSERT INTO users (id,email,sells,password_hash,salt,email_verified_at) VALUES (?, ?, 'Inventory planning tools','x','y',1)").run(other, 'second@example.test')
    db.prepare("INSERT INTO organizations (id,name,kind,created_by,created_at) VALUES (?, 'Second workspace','personal',?,?)").run(other, other, now)
    db.prepare("INSERT INTO memberships (tenant_id,member_id,role,created_at) VALUES (?,?,'owner',?)").run(other, owner, now)
  } finally { db.close() }
} })
let browser, raw
try {
  browser = await chromium.launch(process.env.PW_CHROME ? { executablePath: process.env.PW_CHROME } : {})
  raw = new Database(server.dbPath)
  const context = await newContext(browser, server)
  const page = await context.newPage()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const actions = []
  const exits = []
  page.on('pageerror', error => exits.push(error.message))
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().startsWith(server.base + '/api/')) {
      actions.push({ path: new URL(request.url()).pathname, body: request.postDataJSON(), key: request.headers()['idempotency-key'] })
    }
  })
  const shots = process.env.SHOTS
  const capture = async name => {
    assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth), `${name} fits the screen`)
    if (shots) { await page.evaluate(() => document.fonts.ready); await page.screenshot({path:join(shots, name + '.png')}) }
  }
  const visit = path => page.goto(server.base + path)
  await visit('/app')
  await page.waitForURL('**/app/welcome')
  const field = page.locator('#welcome-site')
  await field.fill(offer + '; find')
  await field.press('Control+Enter')
  await page.getByText('Add who you want to find after “find”.', { exact: true }).waitFor()
  await field.fill(offer + '; find WordPress product companies')
  await field.press('Control+Enter')
  const review = page.getByRole('heading', { name: 'Your first search' })
  await review.waitFor()
  await page.waitForFunction(() => document.activeElement?.id === 'welcome-review')
  await page.getByRole('button', { name: 'Edit search' }).click()
  const audience = page.getByRole('textbox', { name: 'First search', exact: true })
  await audience.fill(query)
  await page.getByRole('button', { name: 'Done editing' }).click()
  assert.equal((await page.getByTestId('welcome-audience').innerText()).trim(), query)
  assert.match(await page.getByTestId('welcome').innerText(), new RegExp(offer))
  assert.deepEqual(actions, [], 'typing and review do not infer, save or start')
  await capture('pill-welcome-review-mobile')
  const start = page.getByRole('button', { name: 'Start search', exact: true })
  const receipt = page.waitForResponse(r => r.url() === server.base + '/api/scan' && r.request().method() === 'POST')
  await start.evaluate(button => { button.click(); button.click() })
  const response = await receipt
  assert.equal(response.status(), 202, 'existing scan route accepted the reviewed request')
  await page.waitForURL(url => url.pathname === '/app' && /^[a-f0-9]{24}$/.test(url.searchParams.get('job_id') ?? ''))
  const job = new URL(page.url()).searchParams.get('job_id')
  const panel = page.getByTestId('home-search-results')
  await panel.getByText('This search is queued.').waitFor()
  assert.deepEqual(actions.map(a => a.path), ['/api/settings/profile', '/api/scan'])
  assert.deepEqual(actions[1].body, { offer, query, reviewed: true, icp: { summary: query } })
  assert.match(actions[1].key, /^[a-f0-9]{32}$/)
  assert.equal(raw.prepare('SELECT count(*) FROM scan_jobs WHERE user_id = ? AND operation_key = ?').pluck().get(owner, actions[1].key), 1)

  raw.prepare("UPDATE scan_jobs SET status='running', attempts=1, claimed_at=?, live_progress=? WHERE id=?").run(now, JSON.stringify({ found: 1, checking: 1, confirmed: 0, companies: [{ name: source.company, state: 'checking' }] }), job)
  await panel.getByText(/Found 1 company, checking proof on 1/).waitFor()
  assert.equal(await panel.locator('.home-search-wave span').first().evaluate(el => getComputedStyle(el).animationName), 'none')
  const stop = panel.getByRole('button', { name: 'Stop this scan' })
  await stop.focus(); await page.keyboard.press('Enter')
  await panel.getByRole('button', { name: 'Keep searching' }).click()
  assert.equal(actions.filter(a => a.path === '/api/scan/cancel').length, 0)
  await capture('pill-running-mobile')

  const db = sqliteDb(raw)
  const { owned } = await finishJob(db, { id: job, user_id: owner, attempts: 1 }, { status: 'done', error: null, candidates: 1,
    leads: [{ name: '', company: source.company, company_domain: host, signal: quote, source_url: source.url, evidence_excerpt: quote,
      dedup_key: source.url, score: 80, fit: 4, intent: 4, action: 4, why: quote, confidence: 90, contact: null,
      event_date: eventDay, date_status: 'unverified', event_date_proof: 'page_bound', source_kind: 'company_site', retrieved_at: now }],
  })
  assert.equal(owned, true)
  const lead = raw.prepare('SELECT id FROM leads WHERE scan_job_id = ?').pluck().get(job)
  const email = `dana@${host}`
  const facts = [...ownSiteBuyerRows(host, { at: now }),
    { connector: 'sitecrawl', kind: 'email', value: email, label: null, source_url: `https://${host}/contact`, source_date: day, retrieved_at: now },
    acceptedMailbox(email, now)]
  for (const [i, fact] of facts.entries()) raw.prepare('INSERT INTO lead_enrichments(id,lead_id,tenant_id,connector,kind,value,label,source_url,source_date,retrieved_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(`${lead}-${i}`, lead, owner, fact.connector, fact.kind, fact.value, fact.label, fact.source_url, fact.source_date, fact.retrieved_at)
  await panel.getByText('1 saved · 1 Ready', { exact: true }).waitFor()
  await panel.getByRole('heading', { name: source.company, exact: true }).waitFor()
  await panel.getByText('Ready', { exact: true }).waitFor()
  const proof = panel.getByText('Show proof', { exact: false })
  await proof.focus(); await page.keyboard.press('Enter')
  assert.equal(await panel.getByRole('link', { name: 'Open source' }).getAttribute('href'), source.url)
  assert.equal((await panel.locator('blockquote').innerText()).trim(), `“${quote}”`)
  await capture('pill-proof-mobile')
  await panel.getByRole('link', { name: 'Open Leads' }).click()
  await page.waitForURL(`**/app/leads?job_id=${job}`)
  assert.equal((await page.getByTestId('lead-total').innerText()).trim(), '1 lead ready to contact')
  await page.locator(`a[href="${source.url}"]`).first().waitFor()

  const home = page.locator('#app-search-query')
  await visit('/app')
  await page.route('**/api/scan', route => route.fulfill({ status: 429, json: { error: 'Please wait before starting another search' } }), { times: 1 })
  await home.fill(query)
  await page.getByRole('button', { name: 'Start search', exact: true }).click()
  await page.getByTestId('search-refused').waitFor()
  assert.equal(await home.inputValue(), query)
  await visit('/app/settings#team')
  const workspace = page.getByLabel('Workspace', { exact: true })
  await workspace.waitFor()
  const switched = page.waitForResponse(r => r.url() === server.base + '/api/workspace/switch')
  await Promise.all([page.waitForEvent('framenavigated', f => f === page.mainFrame()), workspace.selectOption(other)])
  assert.equal((await switched).status(), 200)
  await visit(`/app?job_id=${job}`)
  await panel.getByText('This search isn’t available in this workspace.').waitFor()
  assert.equal(await page.locator('#app-search-query').inputValue(), '')
  await page.getByRole('link', { name: /Edit what you sell/ }).getByText('Inventory planning tools', { exact: false }).waitFor()
  assert.doesNotMatch(await page.locator('main').innerText(), new RegExp(source.company))
  assert.equal(await panel.getByRole('link', { name: 'Open Leads' }).count(), 0)
  for (const endpoint of ['/api/scan/status', '/api/leads']) assert.equal((await context.request.get(`${server.base}${endpoint}?job_id=${job}`)).status(), 404)
  await panel.getByRole('button', { name: 'New search' }).click()
  assert.equal(await home.evaluate(el => el === document.activeElement), true)

  const startFixtureJob = async () => {
    const id = await createQueryJob(db, other, { query }, now)
    raw.prepare("UPDATE scan_jobs SET status='running', attempts=1, claimed_at=? WHERE id=?").run(now, id)
    return { id, user_id: other, attempts: 1 }
  }
  const failed = await startFixtureJob()
  assert.equal((await finishJob(db, failed, { status: 'failed', error: 'research_interrupted', now })).owned, true)
  await visit(`/app?job_id=${failed.id}`)
  await panel.getByRole('button', { name: 'New search' }).waitFor()
  assert.doesNotMatch(await panel.innerText(), /No leads saved|Search complete/)
  const empty = await startFixtureJob()
  assert.equal((await finishJob(db, empty, { status: 'done', error: null, candidates: 0, now })).owned, true)
  await visit(`/app?job_id=${empty.id}`)
  await panel.getByText('0 saved · 0 Ready').waitFor()
  const active = await createQueryJob(db, other, { query }, now)
  await visit(`/app?job_id=${active}`)
  await panel.getByRole('button', { name: 'Stop this scan' }).click()
  await panel.getByRole('button', { name: 'Confirm stop' }).click()
  await panel.getByText('You stopped this search.', { exact: true }).waitFor()
  assert.equal(actions.filter(a => a.path === '/api/scan/cancel').length, 1)
  assert.equal(actions.find(a => a.path === '/api/scan/cancel').body.job_id, active)
  assert.equal(raw.prepare('SELECT error FROM scan_jobs WHERE id = ?').pluck().get(active), 'cancelled')

  await panel.getByRole('button', { name: 'New search' }).click()
  await page.route('**/api/scan', route => route.abort(), { times: 1 })
  const starts = actions.filter(a => a.path === '/api/scan').length
  await home.fill(query)
  await home.press('Enter')
  assert.equal(actions.filter(a => a.path === '/api/scan').length, starts, 'plain Enter is not a confirmation')
  await home.press('Control+Enter')
  await page.getByRole('link', { name: 'Check Leads' }).waitFor()
  assert.equal(actions.filter(a => a.path === '/api/scan').length, starts + 1)
  assert.equal(actions.at(-1).body.offer, 'Inventory planning tools')
  assert.equal(actions.at(-1).body.icp, undefined, 'new Home query does not inherit the saved audience')
  assert.equal(raw.prepare('SELECT count(*) FROM scan_spend_calls').pluck().get(), 0)
  assert.deepEqual(exits, [])
  console.log('Typed search pill: review, one admitted operation, queued/running, 1 saved and 1 Ready in both views, source parity, workspace denial, failed/empty/stopped, and unconfirmed start. No provider work.')
} finally { await browser?.close(); raw?.close(); server.stop() }
