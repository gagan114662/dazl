// Approved typed first-search plan (#2552): signed-in Next, disposable SQLite, and no search worker or provider access.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { confirmLeadReview } from '../../lib/scan/review-confirm.ts'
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
const host = sourceUrl.hostname.replace(/^www\./, '')
const eventDay = sourceUrl.pathname.split('/').slice(1, 4).join('-')
const now = Math.floor(Date.now() / 1000)
const day = new Date(now * 1000).toISOString().slice(0, 10)
const master = randomBytes(32)
const server = await startServer({ env: { SCAN_MAX_CONCURRENT: '0', DAZL_MASTER_KEY: master.toString('base64') }, prepare(path) {
  const db = new Database(path)
  try {
    migrateAllSqlite(db)
    saveKey(db, owner, 'anthropic', 'synthetic-only', master)
    db.prepare("INSERT INTO users (id,email,sells,password_hash,salt,email_verified_at) VALUES (?, ?, 'Inventory planning tools','x','y',1)").run(other, 'second@example.test')
    db.prepare("INSERT INTO organizations (id,name,kind,created_by,created_at) VALUES (?, 'Second workspace','personal',?,?)").run(other, other, now)
    db.prepare("INSERT INTO memberships (tenant_id,member_id,role,created_at) VALUES (?,?,'owner',?)").run(other, owner, now)
    saveKey(db, other, 'anthropic', 'synthetic-only', master)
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
  const exits = []
  page.on('pageerror', error => exits.push(error.message))
  const observePosts = tab => {
    const posts = []
    tab.on('request', request => {
      const url = new URL(request.url())
      if (request.method() !== 'POST' || url.origin !== server.base || !url.pathname.startsWith('/api/')) return
      posts.push({ path: url.pathname, body: request.postDataJSON(), key: request.headers()['idempotency-key'], workspace: request.headers()['x-dazl-search-workspace'] })
    })
    return posts
  }
  const actions = observePosts(page)
  const shots = process.env.SHOTS
  const capture = async name => {
    assert.ok(await page.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth), `${name} fits the screen`)
    if (shots) { await page.evaluate(() => document.fonts.ready); await page.screenshot({path:join(shots, name + '.png')}) }
  }
  const visit = path => page.goto(server.base + path)
  let releaseInitialProfile
  const initialProfileGate = new Promise(resolve => { releaseInitialProfile = resolve })
  const holdInitialProfile = async route => {
    await initialProfileGate
    await route.continue()
  }
  await page.route('**/api/settings/profile', holdInitialProfile, { times: 1 })
  const initialProfile = page.waitForRequest(r => r.url() === `${server.base}/api/settings/profile` && r.method() === 'GET')
  const firstLeadsForm = page.getByTestId('app-search-start')
  const missingOfferField = firstLeadsForm.getByRole('textbox', { name: 'Who do you want to reach?', exact: true })
  const firstLeadsStart = firstLeadsForm.getByRole('button', { name: 'Start search', exact: true })
  try {
    await visit('/app/leads')
    await initialProfile
    assert.equal(await firstLeadsForm.getByTestId('needs-offer').count(), 0)
    assert.ok(await firstLeadsStart.isDisabled())
    await missingOfferField.fill(query)
    await missingOfferField.press('Control+Enter')
  } finally { releaseInitialProfile() }
  const setup = firstLeadsForm.getByTestId('needs-offer').getByRole('link', { name: 'Set it up' })
  await setup.waitFor()
  assert.equal(await setup.getAttribute('href'), '/app/welcome')
  assert.ok(await firstLeadsStart.isDisabled())
  await missingOfferField.press('Control+Enter')
  let profileReads = 0
  let finishRetry
  const retryGate = new Promise(resolve => { finishRetry = resolve })
  const profileRead = async route => {
    if (route.request().method() !== 'GET' || new URL(route.request().frame().url()).pathname !== '/app/welcome') return route.continue()
    if (++profileReads === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    await retryGate
    return route.continue()
  }
  await page.route('**/api/settings/profile', profileRead)
  await visit('/app')
  await page.waitForURL('**/app/welcome')
  const form = page.locator('#welcome-form')
  const field = form.getByRole('textbox', { name: 'What you sell and who to find, or your website' })
  const getSuggestion = form.getByRole('button', { name: 'Get suggestion', exact: true })
  await field.fill('Reach new patients with online booking')
  await getSuggestion.waitFor()
  await field.fill('Find the right hire faster with our ATS')
  await getSuggestion.waitFor()
  await capture('welcome-seller-suggestion-390')
  await page.setViewportSize({ width: 1280, height: 844 })
  await capture('welcome-seller-suggestion-1280')
  await page.setViewportSize({ width: 390, height: 844 })
  const missingOffer = page.getByText('Tell dazl what you sell as well as who to find, or enter your website.', { exact: true })
  const start = form.getByRole('button', { name: 'Start search', exact: true })
  const checkIntroduction = form.getByRole('button', { name: 'Check introduction', exact: true })
  for (const [index, request] of [
    'From our member directory, find translation firms.',
    'Find translation firms, using our member directory.',
    'Find dental clinics with online booking',
    'Could you please reach operations managers at independent pharmacies?',
  ].entries()) {
    await field.fill(request)
    await checkIntroduction.waitFor()
    assert.equal(await start.count(), 0, request)
    assert.equal(await form.getByTestId('welcome-understood').count(), 0, request)
    await missingOffer.waitFor({ state: 'hidden' })
    if (index === 0) await checkIntroduction.click()
    else await field.press('Control+Enter')
    await missingOffer.waitFor()
    assert.deepEqual(actions, [], request)
    if (index === 0) {
      await capture('welcome-source-only-390')
      await page.setViewportSize({ width: 1280, height: 844 })
      await capture('welcome-source-only-1280')
      await page.setViewportSize({ width: 390, height: 844 })
    }
  }
  await field.fill(offer + '; find')
  await field.press('Control+Enter')
  await page.getByText('Add who you want to find after “find”.', { exact: true }).waitFor()
  await field.fill(offer + '; find WordPress product companies')
  await form.getByTestId('welcome-understood').getByText(offer, { exact: true }).waitFor()
  assert.equal(await form.getByTestId('welcome-audience').innerText(), 'WordPress product companies')
  await field.press('Enter')
  await field.fill(`${offer}; find ${query}`)
  assert.equal(await form.getByTestId('welcome-audience').innerText(), query)
  assert.equal(await field.evaluate(el => el === document.activeElement), true, 'inline interpretation does not move focus')
  assert.equal(await form.getByRole('textbox').count(), 1)
  assert.equal(await start.count(), 1)
  assert.equal(await form.getByRole('heading').innerText(), 'Who do you want to reach?')
  assert.equal(await page.getByText(/Step [12] of 2/).count(), 0)
  assert.deepEqual(actions, [], 'no offer, a buyer-only request, typing and plain Enter do not infer, save or start')
  const retryWorkspace = form.getByRole('button', { name: 'Retry workspace check' })
  await retryWorkspace.waitFor()
  assert.ok(await start.isDisabled())
  await capture('welcome-workspace-unconfirmed-390')
  const requestedRetry = page.waitForRequest(req => req.url() === server.base + '/api/settings/profile' && req.method() === 'GET')
  try {
    await retryWorkspace.click()
    await requestedRetry
    assert.ok(await start.isDisabled())
    assert.equal(await field.inputValue(), `${offer}; find ${query}`)
    await field.press('Control+Enter')
    assert.deepEqual(actions, [], 'waiting for the workspace retry cannot infer, save or start')
  } finally { finishRetry() }
  await page.waitForFunction(() => !document.querySelector('[data-testid="welcome-next"]')?.disabled)
  await page.unroute('**/api/settings/profile', profileRead)
  assert.equal(profileReads, 2)
  assert.equal(await field.inputValue(), `${offer}; find ${query}`)
  assert.deepEqual(actions, [], 'workspace confirmation alone does not start a search')
  await capture('welcome-one-box-390')
  await page.setViewportSize({ width: 1280, height: 844 })
  await capture('welcome-one-box-1280')
  await page.setViewportSize({ width: 390, height: 844 })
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
  assert.deepEqual(actions.map(a => a.workspace), [owner, owner], 'both reviewed writes carry their original workspace')
  assert.match(actions[1].key, /^[a-f0-9]{32}$/)
  const replay = scope => context.request.post(`${server.base}/api/scan`, {
    headers: { 'Idempotency-Key': actions[1].key, 'X-Dazl-Search-Workspace': scope }, data: actions[1].body,
  })
  const matchingReplay = await replay(owner)
  assert.equal(matchingReplay.status(), 200)
  assert.deepEqual(await matchingReplay.json(), { job_id: job, status: 'pending', repeat: true })
  const mismatchedReplay = await replay(other)
  assert.equal(mismatchedReplay.status(), 409, 'the workspace check precedes an otherwise valid replay')
  assert.deepEqual(await mismatchedReplay.json(), { error: 'workspace_changed' })
  assert.equal(raw.prepare('SELECT count(*) FROM scan_jobs WHERE user_id = ? AND operation_key = ?').pluck().get(owner, actions[1].key), 1)

  raw.prepare("UPDATE scan_jobs SET status='running', attempts=1, claimed_at=?, live_progress=? WHERE id=?").run(now, JSON.stringify({ found: 1, checking: 1, confirmed: 0, companies: [{ name: source.company, state: 'checking' }] }), job)
  await panel.getByText(/Found 1 company, checking proof on 1/).waitFor()
  assert.equal(await panel.locator('.home-search-wave span').first().evaluate(el => getComputedStyle(el).animationName), 'none')
  const stop = panel.getByRole('button', { name: 'Stop this scan' })
  await stop.focus(); await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.textContent === 'Keep searching')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.textContent === 'Stop this scan')
  assert.equal(actions.filter(a => a.path === '/api/scan/cancel').length, 0)
  await capture('pill-running-mobile')

  const leadsRead = `**/api/leads?job_id=${job}`
  const statusRead = `**/api/scan/status?job_id=${job}`
  await page.route(leadsRead, route => route.fulfill({ json: { job_id: job, status: 'unknown', leads: [] } }), { times: 1 })
  await panel.getByText('Could not load the saved leads.').waitFor()
  assert.match(await panel.getByTestId('home-search-counts').innerText(), /Ready count unavailable/)
  await page.route(statusRead, route => route.fulfill({ json: { job_id: job, status: 'running', lead_count: -1 } }), { times: 1 })
  await panel.getByText('Could not read search progress.').waitFor()

  const db = sqliteDb(raw)
  // Publish the lead and its evidence together; polling must not observe a terminal count before the fixture is ready.
  raw.exec('BEGIN IMMEDIATE')
  try {
    const { owned } = await finishJob(db, { id: job, user_id: owner, attempts: 1 }, { status: 'done', error: null, candidates: 1,
      leads: [{ name: '', company: source.company, signal: quote, source_url: source.url, evidence_excerpt: quote,
        dedup_key: source.url, score: 80, fit: 4, intent: 4, action: 4, why: quote, confidence: 90, contact: null,
        event_date: eventDay, date_status: 'unverified', event_date_proof: 'page_bound', source_kind: 'company_site', retrieved_at: now }],
    })
    assert.equal(owned, true)
    const lead = raw.prepare('SELECT id FROM leads WHERE scan_job_id = ?').pluck().get(job)
    const email = `dana@${host}`
    raw.prepare('UPDATE leads SET company_domain = ? WHERE id = ? AND scan_job_id = ?').run(host, lead, job)
    const facts = [...ownSiteBuyerRows(host, { at: now, title: 'Founder' }),
      { connector: 'sitecrawl', kind: 'email', value: email, label: null, source_url: `https://${host}/contact`, source_date: day, retrieved_at: now },
      acceptedMailbox(email, now)]
    for (const [i, fact] of facts.entries()) raw.prepare('INSERT INTO lead_enrichments(id,lead_id,tenant_id,connector,kind,value,label,source_url,source_date,retrieved_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(`${lead}-${i}`, lead, owner, fact.connector, fact.kind, fact.value, fact.label, fact.source_url, fact.source_date, fact.retrieved_at)
    assert.equal(await confirmLeadReview(db, owner, lead, now), true)
    raw.prepare('UPDATE scan_jobs SET enrich_started_at = ?, enrich_finished_at = NULL WHERE id = ?').run(Math.floor(Date.now() / 1000), job)
    raw.exec('COMMIT')
  } finally { if (raw.inTransaction) raw.exec('ROLLBACK') }
  await panel.getByText('Finishing contact and fit checks.').waitFor()
  assert.equal(await stop.count(), 0, 'the worker has already finished the cancellable part')
  const staleRows = route => route.fulfill({ json: { job_id: job, status: 'running', leads: [] } })
  await page.route(leadsRead, staleRows)
  raw.prepare('UPDATE scan_jobs SET enrich_finished_at = ? WHERE id = ?').run(Math.floor(Date.now() / 1000), job)
  await panel.getByRole('button', { name: 'New search' }).waitFor()
  await panel.getByText('1 saved · Ready count unavailable', { exact: true }).waitFor()
  await panel.getByText('Could not load the saved leads.').waitFor()
  await page.unroute(leadsRead, staleRows)
  await panel.getByRole('button', { name: 'Check again' }).click()
  await panel.getByText('1 saved · 1 Ready', { exact: true }).waitFor()
  await panel.getByRole('heading', { name: source.company, exact: true }).waitFor()
  await panel.getByText('Ready', { exact: true }).waitFor()
  const proof = panel.getByText('Show proof', { exact: false })
  await proof.focus(); await page.keyboard.press('Enter')
  assert.equal(await panel.getByRole('link', { name: 'Open source' }).getAttribute('href'), source.url)
  assert.equal((await panel.locator('blockquote').innerText()).trim(), `Unconfirmed quote: “${quote}”`)
  await capture('pill-proof-mobile')
  await panel.getByRole('link', { name: 'Open Leads' }).click()
  await page.waitForURL(`**/app/leads?job_id=${job}`)
  assert.equal((await page.getByTestId('lead-total').innerText()).trim(), '1 lead ready to contact')
  await page.getByTestId('leads-table').getByRole('button', { name: source.company, exact: true }).click()
  const details = page.getByRole('complementary', { name: `${source.company}: details` })
  await details.getByText('Why we picked them', { exact: true }).click()
  const leadsSource = details.getByTestId('why-picked-reason').getByRole('link')
  await leadsSource.waitFor()
  assert.equal(await leadsSource.getAttribute('href'), source.url)

  const homeForm = page.getByTestId('app-search-start')
  const home = homeForm.getByRole('textbox', { name: 'Who do you want to reach?', exact: true })
  await page.setViewportSize({ width: 1280, height: 844 })
  await visit(`/app?job_id=${job}`)
  await panel.getByRole('link', { name: 'Open Leads' }).waitFor()
  await capture('pill-home-desktop')
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Search', exact: true }).click()
  await page.waitForURL(url => url.pathname === '/app' && !url.searchParams.has('job_id'))
  await panel.waitFor({ state: 'detached' })
  assert.equal(await homeForm.getByRole('textbox').count(), 1)
  assert.equal(await home.isEditable(), true)
  assert.equal(await home.inputValue(), '')
  await page.route('**/api/scan', route => route.fulfill({ status: 429, json: { error: 'Please wait before starting another search' } }), { times: 1 })
  await home.fill(query)
  await page.getByRole('button', { name: 'Start search', exact: true }).click()
  await page.getByTestId('search-refused').waitFor()
  assert.equal(await home.inputValue(), query)
  const workspaceRead = '**/api/workspace'
  const unavailable = route => route.fulfill({ status: 503, json: { error: 'unavailable' } })
  await page.route(workspaceRead, unavailable)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  const checkWorkspace = page.getByRole('button', { name: 'Check workspace' })
  await checkWorkspace.waitFor()
  const startHome = page.getByRole('button', { name: 'Start search', exact: true })
  assert.ok(await startHome.isDisabled())
  assert.equal(await home.inputValue(), query)
  await page.unroute(workspaceRead, unavailable)
  await checkWorkspace.click()
  await checkWorkspace.waitFor({ state: 'detached' })
  assert.ok(await startHome.isEnabled())
  assert.equal(await home.inputValue(), query)
  const proofTab = await context.newPage()
  await proofTab.goto(`${server.base}/app?job_id=${job}`)
  const retainedProof = proofTab.getByTestId('home-search-results')
  await retainedProof.getByRole('heading', { name: source.company, exact: true }).waitFor()
  const staleWelcome = await context.newPage()
  const staleWelcomePosts = observePosts(staleWelcome)
  await staleWelcome.goto(`${server.base}/app/welcome`)
  await staleWelcome.locator('#welcome-site').fill(`${offer}; find ${query}`)
  await staleWelcome.getByTestId('welcome-understood').waitFor()
  await staleWelcome.waitForFunction(() => !document.querySelector('[data-testid="welcome-next"]')?.disabled)

  const fallback = await context.newPage()
  const fallbackPosts = observePosts(fallback)
  const fallbackQuery = 'Independent design studios'
  let releaseProfile, releaseSuggestion
  const profileGate = new Promise(resolve => { releaseProfile = resolve })
  const suggestionGate = new Promise(resolve => { releaseSuggestion = resolve })
  await fallback.route('**/api/settings/profile', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    await profileGate
    await route.continue()
  })
  await fallback.route('**/api/scan/icp-from-url', async route => {
    await suggestionGate
    await route.fulfill({ headers: { 'X-Dazl-Search-Workspace': owner }, json: { sells: offer, icp: { summary: fallbackQuery, who: [fallbackQuery] } } })
  })
  await fallback.goto(`${server.base}/app/welcome`, { waitUntil: 'domcontentloaded' })
  await fallback.locator('#welcome-site').fill(offer)
  const suggesting = fallback.waitForRequest(r => new URL(r.url()).pathname === '/api/scan/icp-from-url')
  await fallback.getByRole('button', { name: 'Get suggestion' }).click()
  await suggesting
  const profileLoaded = fallback.waitForResponse(r => new URL(r.url()).pathname === '/api/settings/profile' && r.request().method() === 'GET')
  releaseProfile()
  await (await profileLoaded).finished()
  releaseSuggestion()
  await fallback.locator('#welcome-form').getByRole('region', { name: 'Suggested search' }).waitFor()
  await fallback.route('**/api/scan', route => route.fulfill({ status: 409, json: { error: 'scan_active' } }), { times: 1 })
  const fallbackStart = fallback.waitForRequest(r => new URL(r.url()).pathname === '/api/scan')
  await fallback.getByRole('button', { name: 'Start search', exact: true }).click()
  assert.equal((await fallbackStart).headers()['x-dazl-search-workspace'], owner, 'the suggested review uses the workspace that supplied it')
  await fallback.getByRole('link', { name: 'See the running search' }).click()
  await fallback.waitForURL('**/app/leads')
  const fallbackForm = fallback.getByTestId('app-search-start')
  const fallbackField = fallbackForm.getByRole('textbox', { name: 'Who do you want to reach?', exact: true })
  await fallback.waitForFunction(query => document.querySelector('#app-search-query')?.value === query, fallbackQuery)
  assert.equal(await fallbackForm.getByRole('textbox').count(), 1)
  const leadsStart = fallbackForm.getByRole('button', { name: 'Start search', exact: true })
  await fallbackField.fill('')
  assert.ok(await fallbackField.evaluate(field => field.validity.valueMissing))
  await leadsStart.click()
  await fallbackField.fill(fallbackQuery)
  await fallbackField.press('Enter')
  await fallbackField.fill(` ${fallbackQuery} `)
  let answerLeadsStart
  const leadsStartGate = new Promise(resolve => { answerLeadsStart = resolve })
  const holdLeadsStart = async route => {
    await leadsStartGate
    await route.fulfill({ status: 429, json: { error: 'Please wait before starting another search' } })
  }
  await fallback.route('**/api/scan', holdLeadsStart)
  const sentFromLeads = fallback.waitForRequest(r => new URL(r.url()).pathname === '/api/scan')
  try {
    await fallbackField.press('Control+Enter')
    const sent = await sentFromLeads
    assert.deepEqual(sent.postDataJSON(), { offer, query: fallbackQuery })
    assert.equal(sent.headers()['x-dazl-search-workspace'], owner)
    const starting = fallbackForm.getByRole('button', { name: 'Starting…', exact: true })
    await starting.waitFor()
    assert.ok(await starting.isDisabled())
    await fallbackField.press('Control+Enter')
  } finally { answerLeadsStart() }
  await fallback.getByTestId('search-refused').waitFor()
  await fallback.unroute('**/api/scan', holdLeadsStart)
  assert.deepEqual(fallbackPosts.map(a => a.path), ['/api/scan/icp-from-url', '/api/settings/profile', '/api/scan', '/api/scan'],
    'Leads only sends its one explicit submit, not the empty field, plain Enter or a duplicate while pending')

  const settings = await context.newPage()
  await settings.goto(`${server.base}/app`)
  await settings.route('**/api/scan', route => route.fulfill({ status: 409, json: { error: 'scan_active' } }))
  await settings.locator('#app-search-query').fill(query)
  await settings.getByRole('button', { name: 'Start search', exact: true }).click()
  await settings.getByTestId('search-refused').waitFor()

  // #2341: switching in Settings must replace the goal and discard the old workspace's draft without reloading Home.
  const previousGoal = 'Schedule product demos'
  const nextGoal = 'Renew customer subscriptions'
  const saved = await context.request.post(`${server.base}/api/home/goal`, {
    headers: { origin: server.base }, data: { tenantId: owner, goal: { description: previousGoal, target: 25, dueDate: '2027-03-31' } },
  })
  assert.equal(saved.status(), 200)
  raw.prepare('INSERT INTO workspace_goals (tenant_id, description, target, due_date) VALUES (?, ?, ?, ?)').run(other, nextGoal, 12, '2027-06-30')
  const goalTabs = await Promise.all([context.newPage(), context.newPage()])
  const goals = await Promise.all(goalTabs.map(async tab => {
    await tab.goto(`${server.base}/app`)
    const goal = tab.getByRole('region', { name: 'Workspace goal' })
    await goal.getByText(previousGoal, { exact: false }).waitFor()
    return goal
  }))
  const oldDraft = goals[1].getByLabel('Description')
  await goals[1].getByRole('button', { name: 'Edit goal' }).click()
  await oldDraft.fill('Schedule more product demos')

  await settings.goto(`${server.base}/app/settings#team`)
  const workspace = settings.getByLabel('Workspace', { exact: true })
  await workspace.waitFor()
  const switched = settings.waitForResponse(r => r.url() === server.base + '/api/workspace/switch')
  await workspace.selectOption(other)
  assert.equal((await switched).status(), 200)
  for (const goal of goals) {
    await goal.getByText(nextGoal, { exact: false }).waitFor()
    assert.equal(await goal.getByText(previousGoal, { exact: false }).count(), 0)
    assert.equal(await goal.getByLabel('Description').count(), 0)
    assert.match(await goal.innerText(), /Target 12 · Due 2027-06-30/)
  }
  await Promise.all(goalTabs.map(tab => tab.close()))
  await retainedProof.waitFor({ state: 'detached' })
  const readProfile = async () => {
    const response = await context.request.get(`${server.base}/api/settings/profile`)
    assert.equal(response.status(), 200)
    return response.json()
  }
  const secondProfile = await readProfile()
  assert.equal(secondProfile.workspace_id, other)
  assert.equal(secondProfile.sells, 'Inventory planning tools')
  const profileRefusal = staleWelcome.waitForResponse(r => r.url() === server.base + '/api/settings/profile' && r.request().method() === 'POST')
  await staleWelcome.getByRole('button', { name: 'Start search', exact: true }).click()
  const refusedSave = await profileRefusal
  assert.equal(refusedSave.status(), 409)
  assert.deepEqual(await refusedSave.json(), { error: 'workspace_changed' })
  await staleWelcome.getByRole('link', { name: 'Review workspace' }).waitFor()
  assert.deepEqual(await readProfile(), secondProfile, 'the mismatched request cannot update the other workspace profile')
  assert.deepEqual(staleWelcomePosts.map(a => a.path), ['/api/settings/profile'], 'a refused profile write cannot start a scan')
  await staleWelcome.close()
  const deniedFallback = fallback.waitForResponse(r => new URL(r.url()).pathname === '/api/scan' && r.request().method() === 'POST')
  await fallbackField.press('Control+Enter')
  const fallbackResponse = await deniedFallback
  assert.equal(fallbackResponse.status(), 409)
  assert.equal((await fallbackResponse.json()).error, 'workspace_changed')
  assert.deepEqual(fallbackResponse.request().postDataJSON(), { offer, query: fallbackQuery }, 'Leads sends the saved seller with the explicitly submitted request')
  await fallback.getByRole('link', { name: 'Review workspace' }).waitFor()
  assert.equal(await fallbackField.inputValue(), '')
  assert.deepEqual(fallbackPosts.map(a => a.path), ['/api/scan/icp-from-url', '/api/settings/profile', '/api/scan', '/api/scan', '/api/scan'])
  await fallback.close()
  await settings.goto(`${server.base}/app`)
  await settings.getByRole('link', { name: /Edit what you sell/ }).waitFor()
  assert.equal(await settings.locator('#app-search-query').inputValue(), '', 'Home was unmounted when the old draft’s workspace changed')
  for (const tab of [page, proofTab]) {
    await tab.getByRole('link', { name: /Edit what you sell/ }).getByText('Inventory planning tools', { exact: false }).waitFor()
    assert.equal(await tab.locator('#app-search-query').inputValue(), '')
    assert.doesNotMatch(await tab.getByTestId('app-search-start').innerText(), /design review software/)
  }
  const staleStart = await context.request.post(`${server.base}/api/scan`, {
    headers: { 'X-Dazl-Search-Workspace': owner }, data: { offer, query },
  })
  assert.equal(staleStart.status(), 409)
  assert.equal((await staleStart.json()).error, 'workspace_changed')
  assert.equal(raw.prepare('SELECT count(*) FROM scan_jobs WHERE user_id = ?').pluck().get(other), 0)
  await settings.close(); await proofTab.close()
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
  const partial = await startFixtureJob()
  const partialLead = { name: '', company: source.company, signal: quote, source_url: source.url, evidence_excerpt: quote,
    dedup_key: source.url, score: 80, fit: 4, intent: 4, action: 4, confidence: 90, contact: null, event_date: eventDay,
    date_status: 'unverified', retrieved_at: now }
  assert.equal((await finishJob(db, partial, { status: 'pending', error: null, leads: [partialLead], now })).owned, true)
  await visit(`/app?job_id=${partial.id}`)
  await stop.click()
  await panel.getByRole('button', { name: 'Confirm stop' }).click()
  await panel.getByText('We kept one lead. Review the saved results below.', { exact: true }).waitFor()
  assert.match(await panel.getByTestId('home-search-counts').innerText(), /^1 saved/)
  assert.equal(raw.prepare('SELECT error FROM scan_jobs WHERE id = ?').pluck().get(partial.id), 'stopped_early')

  await panel.getByRole('button', { name: 'New search' }).click()
  let admitStatus, admitted
  await page.route('**/api/scan', async route => {
    const response = await route.fetch()
    admitStatus = response.status()
    admitted = await response.json()
    await route.abort()
  }, { times: 1 })
  const starts = actions.filter(a => a.path === '/api/scan').length
  const homeStart = page.getByRole('button', { name: 'Start search', exact: true })
  await panel.waitFor({ state: 'detached' })
  await homeStart.waitFor()
  assert.equal(await home.inputValue(), '')
  assert.ok(await home.evaluate(field => field.validity.valueMissing))
  await homeStart.click()
  assert.equal(actions.filter(a => a.path === '/api/scan').length, starts, 'an empty request cannot start a search')
  await home.fill(query)
  await home.press('Enter')
  assert.equal(actions.filter(a => a.path === '/api/scan').length, starts, 'plain Enter is not a confirmation')
  await home.press('Control+Enter')
  await page.getByRole('link', { name: 'Check Leads' }).waitFor()
  assert.equal(admitStatus, 202, `the real route admitted the request before the reply was lost (${admitted?.error ?? 'no error code'})`)
  assert.equal(actions.filter(a => a.path === '/api/scan').length, starts + 1)
  assert.equal(actions.at(-1).body.offer, 'Inventory planning tools')
  assert.equal(actions.at(-1).body.icp, undefined, 'new Home query does not inherit the saved audience')
  const active = admitted.job_id
  assert.equal(raw.prepare('SELECT id FROM scan_jobs WHERE user_id = ? AND operation_key = ?').pluck().get(other, actions.at(-1).key), active)
  await home.press('Control+Enter')
  assert.equal(actions.filter(a => a.path === '/api/scan').length, starts + 1)

  const pendingRead = await context.request.get(`${server.base}/api/scan/status?job_id=${active}`)
  const pending = await pendingRead.json()
  assert.equal(pending.status, 'pending')
  const heldProgress = `**/api/scan/status?job_id=${active}`
  const pendingSnapshot = route => route.fulfill({ json: pending })
  await page.route(heldProgress, pendingSnapshot)
  let cancelStatus
  await page.route('**/api/scan/cancel', async route => {
    cancelStatus = (await route.fetch()).status()
    await route.abort()
  }, { times: 1 })
  await visit(`/app?job_id=${active}`)
  await stop.click()
  await panel.getByRole('button', { name: 'Confirm stop' }).click()
  await panel.getByText('We couldn’t confirm the stop. Check progress before trying again.').waitFor()
  assert.equal(cancelStatus, 200)
  assert.equal(actions.filter(a => a.path === '/api/scan/cancel' && a.body.job_id === active).length, 1)
  assert.equal(raw.prepare('SELECT error FROM scan_jobs WHERE id = ?').pluck().get(active), 'cancelled')
  await page.unroute(heldProgress, pendingSnapshot)
  await panel.getByText('You stopped this search.', { exact: true }).waitFor()
  assert.equal(actions.filter(a => a.path === '/api/scan').length, starts + 1, 'the lost start receipt never triggered another start')
  assert.equal(raw.prepare('SELECT count(*) FROM scan_spend_calls').pluck().get(), 0)
  assert.deepEqual(exits, [])
  console.log('Typed search pill: seller suggestions, explicit Home and Leads starts, scoped replay and profile refusals, proof parity, keyboard stop, and lost receipts without duplicate starts. No provider work.')
} finally { await browser?.close(); raw?.close(); server.stop() }
