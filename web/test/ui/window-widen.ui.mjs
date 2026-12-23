// Rendered check, fully stubbed (no server, db, network or key). Run: cd web && NODE_PATH=<dir with esbuild and playwright> node test/ui/window-widen.ui.mjs
// #198 live check, point 4 (owner direction #204): a search's time window held older results, and the leads page said so
// with no way to widen it. The leads page offers a new search with twice the window beside the notice; showing or
// pressing it starts nothing. Pressing it opens the one search form (GetFoolish/dazl-qa#6) with the request rewritten to
// the wider window, and a search starts only when that request is sent from there (Home's conversation box, #2552). Only undated
// results: no widening is offered (no window brings them back). SHOT_LEADS / SHOT_FORM save screenshots.
// SKIP (exit 0) without esbuild/playwright.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const require = createRequire(import.meta.url)
let esbuild, chromium
try { esbuild = require('esbuild'); ({ chromium } = require('playwright')) } catch (e) { console.log(`SKIP: ${e.message.split('\n')[0]}`); process.exit(0) }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const bundle = async entry => (await esbuild.build({
  stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; ${entry}`, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error', alias: { '@': root },
  // process.env as a whole object: Leads links through next/link, whose client runtime reads process.env.__NEXT_* values.
  define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' },
  plugins: [{ name: 'node-shims', setup(b) { b.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'crypto-shim', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export const createHash = () => ({ update() { return this }, digest() { return "shim" } }); export const randomBytes = () => { throw new Error("crypto-shim: randomBytes must never execute in a browser fixture - bundling only") }', loader: 'js' })) } }],
})).outputFiles[0].text
const leadsJs = await bundle(`import LeadsClient from '@/app/app/leads/leads-client'; createRoot(document.getElementById('root')).render(<LeadsClient />)`)
const homeJs = await bundle(`import HomeSearch from '@/app/app/home-search'; createRoot(document.getElementById('root')).render(<HomeSearch />)`)

// The request of the #198 live check on dazl.ai; the leads are synthetic.
const REQUEST = 'Companies that recently announced opening a new office or facility in the past 90 days'
const WIDENED = 'Companies that recently announced opening a new office or facility in the past 180 days'
const JOB = 'c'.repeat(24); const NEXT_JOB = 'd'.repeat(24)
const ICP = { summary: 'Companies that recently opened a new office or facility', who: ['Operations lead'], industries: [], sizes: [], where: [], signals: ['new office or facility'], exclude: [], window_days: 90 }
const ago = days => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)
const lead = (n, company, over) => ({ id: String(n).repeat(24), name: '', company, contact: null, signal: `${company} opened a new office`, source_url: `https://news.example/${n}`, score: 70, evidence_excerpt: `${company} opened a new office`, date_status: 'unverified', confidence: 80, company_domain: null, human_confirmed_at: null, human_confirmed_from: null, fit: 4, intent: 3, action: 3, why: `${company} opened a new office.`, signals: null, icp_match: null, enrichments: [], events: [], ...over })
const OLDER_AND_UNDATED = [
  lead(1, 'Northwind Logistics', { event_date: ago(20), review_reason: null }),
  lead(2, 'Larkspur Fabrication', { event_date: ago(150), review_reason: 'outside_window', window_held: true }),
  lead(3, 'Copperline Studio', { event_date: ago(200), review_reason: 'outside_window', window_held: true }),
  lead(4, 'Quillfeather Analytics', { event_date: null, review_reason: 'outside_window_undated', window_held: true }),
]
const UNDATED_ONLY = [lead(4, 'Quillfeather Analytics', { event_date: null, review_reason: 'outside_window_undated', window_held: true })]

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const html = src => `<!doctype html><html><head>${process.env.APP_CSS ? '<link rel="stylesheet" href="/app.css">' : ''}</head><body><div id="root"></div><script src="${src}"></script></body></html>`
const browser = await chromium.launch(process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {})
async function open(leads, width = 1280) {
  const calls = []; const posted = []
  const page = await browser.newPage({ viewport: { width, height: 900 } })
  const errors = []; page.on('pageerror', e => errors.push(String(e)))
  await page.route('**/*', async route => {
    const req = route.request(); const u = new URL(req.url()); const m = req.method()
    if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: html(u.pathname === '/app' ? '/home.js' : '/leads.js') })
    if (u.pathname === '/home.js' || u.pathname === '/leads.js') return route.fulfill({ contentType: 'text/javascript', body: u.pathname === '/home.js' ? homeJs : leadsJs })
    if (u.pathname === '/app.css' && process.env.APP_CSS) return route.fulfill({ path: process.env.APP_CSS, contentType: 'text/css' })
    if (!u.pathname.startsWith('/api/')) return route.fulfill({ status: 204, body: '' })
    calls.push(`${m} ${u.pathname}`)
    // Home reads each message with POST /api/talk first; answered as a server with no model, a first message is the search.
    if (u.pathname === '/api/talk' && m === 'POST') return json(route, { error: 'no_model' }, 503)
    if (u.pathname === '/api/scan' && m === 'POST') { posted.push(req.postDataJSON()); return json(route, { job_id: NEXT_JOB }) }
    if (u.pathname === '/api/scan/status') return json(route, { status: 'done', lead_count: leads.length, query: REQUEST, icp: ICP, icp_source: 'inferred', attempts: 1, max_attempts: 3 })
    if (u.pathname === '/api/leads') return json(route, { job_id: u.searchParams.get('job_id'), status: 'done', hidden_count: 0, leads })
    if (u.pathname === '/api/scan/jobs') return json(route, { jobs: [] })
    if (u.pathname === '/api/settings/profile') return json(route, { sells: 'Office fit-out project management', website: '' })
    if (u.pathname === '/api/usage') return json(route, { billing_available: false })
    return json(route, {}, 404)
  })
  await page.goto(`http://dazl.test/app/leads?job_id=${JOB}`)
  await page.getByTestId('window-notice').waitFor({ timeout: 15000 })
  return { page, calls, posted, errors }
}
// POST /api/track is the page's usage event (leads_shown); every other write would be the page acting on the user's behalf.
const started = calls => calls.filter(c => !c.startsWith('GET ') && c !== 'POST /api/track')

// 1. Older results: the notice offers the wider search, and nothing starts until it is sent from the form.
{
  const { page, calls, posted, errors } = await open(OLDER_AND_UNDATED)
  const notice = page.getByTestId('window-notice')
  await notice.getByText('2 results are older than your 90-day window and 1 lead has no usable date (missing, invalid or in the future). They are kept as research only: not drafted or sent, even after you review the source.').waitFor()
  const widen = notice.getByRole('link', { name: 'New search with a 180-day window' })
  await widen.waitFor()
  assert.equal(await widen.getAttribute('href'), '/app#new-search')
  await notice.getByText('Opens the search form with your request set to the last 180 days. Nothing runs until you send it, and that search uses your usual search budget.').waitFor()
  await page.waitForTimeout(500)
  assert.deepEqual(started(calls), [], 'showing the offer starts nothing')
  if (process.env.SHOT_LEADS) await notice.scrollIntoViewIfNeeded().then(() => page.screenshot({ path: process.env.SHOT_LEADS }))
  await widen.click()
  await page.waitForURL('http://dazl.test/app#new-search')
  const field = page.locator('#app-search-query')
  await page.waitForFunction(() => document.querySelector('#app-search-query')?.value.length > 0, null, { timeout: 10000 })
  assert.equal(await field.inputValue(), WIDENED, 'the form holds the request with the wider window')
  const start = page.locator('form#new-search button[aria-keyshortcuts]')
  await page.waitForFunction(() => !document.querySelector('form#new-search button[aria-keyshortcuts]')?.disabled, null, { timeout: 10000 })
  await page.waitForTimeout(500)
  assert.deepEqual(started(calls), [], 'pressing the offer starts nothing either')
  assert.equal(posted.length, 0)
  if (process.env.SHOT_FORM) await page.screenshot({ path: process.env.SHOT_FORM })
  await start.click()
  await page.getByTestId('talk-log').getByText(`I am looking for: ${WIDENED}.`).waitFor({ timeout: 10000 })
  assert.equal(posted.length, 1, 'sending it starts one search')
  assert.equal(posted[0].query, WIDENED, 'the search started is the widened request')
  await page.goto('http://dazl.test/app#new-search')
  await page.locator('#app-search-query').waitFor()
  await page.waitForTimeout(500)
  assert.equal(await page.locator('#app-search-query').inputValue(), '', 'the handed-over request is used once')
  assert.deepEqual(errors, [])
  await page.close()
}
// 2. Only undated results: the notice says so and offers no widening.
{
  const { page, calls } = await open(UNDATED_ONLY)
  await page.getByTestId('window-notice').getByText(/^1 lead has no usable date/).waitFor()
  assert.equal(await page.getByTestId('widen-window').count(), 0, 'no window brings an undated result back')
  assert.deepEqual(started(calls), [])
  await page.close()
}
await browser.close()
console.log('OK: older results offer a 180-day search that only fills the form; sending it starts it once; undated-only results offer no widening (all calls stubbed)')
