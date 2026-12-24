// Rendered check, fully stubbed (no server, db, network or key). Run: cd web && NODE_PATH=<dir with esbuild and playwright> node test/ui/past-scans-older.ui.mjs
// A returning customer with more than 20 searches opens the older ones from Past scans: "Show older searches" reads the page
// after the last card (GET /api/scan/jobs?before=<its id>), adds those cards, each opening its own search, and goes away when
// nothing older remains. A failed read says so and can be tried again. SKIP (exit 0) without esbuild/playwright.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const require = createRequire(import.meta.url)
let esbuild, chromium
try { esbuild = require('esbuild'); ({ chromium } = require('playwright')) } catch (e) { console.log(`SKIP: ${e.message.split('\n')[0]}`); process.exit(0) }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const bundle = await esbuild.build({
  stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; import LeadsClient from '@/app/app/leads/leads-client'; createRoot(document.getElementById('root')).render(<LeadsClient />)`, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error', alias: { '@': root },
  define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' },
  plugins: [{ name: 'node-shims', setup(b) { b.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'crypto-shim', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export const createHash = () => ({ update() { return this }, digest() { return "shim" } }); export const randomBytes = () => { throw new Error("crypto-shim: randomBytes must never execute in a browser fixture - bundling only") }', loader: 'js' })) } }],
})
const js = bundle.outputFiles[0].text
const id = n => n.toString(16).padStart(24, '0')
// 25 searches, newest first: search 25 down to search 1, a minute apart
const job = n => ({ id: id(n), status: 'done', error: null, query: `Example search ${n}`, business_name: 'Example', csv_domain: null, created_at: 1_790_000_000 + n * 60, finished_at: 1_790_000_030 + n * 60, candidates: 3, verified: 0, needs_review: 0, dropped: 0, lead_count: 2, test_only: false })
const ALL = Array.from({ length: 25 }, (_, i) => job(25 - i))
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  const reads = []
  let failNext = true
  await page.route('**/*', async route => {
    const u = new URL(route.request().url()); const m = route.request().method()
    if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' })
    if (u.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js })
    if (!u.pathname.startsWith('/api/')) return route.fulfill({ status: 204, body: '' })
    assert.equal(m, 'GET', `viewing past scans starts nothing (${m} ${u.pathname})`)
    if (u.pathname === '/api/scan/jobs') {
      const before = u.searchParams.get('before')
      reads.push(before)
      if (before === null) return json(route, { jobs: ALL.slice(0, 20), more: true, totals: { searches: 25, finished: 25 } })
      if (failNext) { failNext = false; return json(route, { error: 'unavailable' }, 503) }
      const from = ALL.findIndex(j => j.id === before) + 1
      return json(route, { jobs: ALL.slice(from, from + 20), more: from + 20 < ALL.length, totals: { searches: 25, finished: 25 } })
    }
    if (u.pathname === '/api/campaigns') return json(route, { campaigns: [] })
    return json(route, {}, 404)
  })
  await page.goto('http://dazl.test/app/leads')
  const cards = page.getByTestId('past-scan')
  await cards.nth(19).waitFor({ timeout: 10000 })
  assert.equal(await cards.count(), 20, 'the newest 20 searches are listed first')
  const older = page.getByRole('button', { name: 'Show older searches', exact: true })
  await older.waitFor({ timeout: 5000 })

  await older.click()
  await page.getByText('Couldn’t load older searches').waitFor({ timeout: 5000 })
  assert.equal(await cards.count(), 20, 'a failed read adds no card')
  assert.equal(await older.isEnabled(), true, 'a failed read can be tried again')

  await older.click()
  await cards.nth(24).waitFor({ timeout: 5000 })
  assert.equal(await cards.count(), 25, 'the 5 older searches are added below the newest 20')
  assert.deepEqual(await page.getByTestId('past-scan-title').allInnerTexts(), ALL.map(j => j.query), 'each search once, newest first')
  assert.equal(await cards.nth(24).getByRole('link', { name: 'Open' }).getAttribute('href'), `/app/leads?job_id=${id(1)}`, 'the oldest search opens its own leads')
  assert.deepEqual(reads, [null, id(6), id(6)], 'each older page is read after the last card shown')
  assert.equal(await older.count(), 0, 'nothing older remains, so the button goes')
  assert.equal(await page.getByText('Couldn’t load older searches').count(), 0, 'the failure note goes once a read works')
  await page.close()
} finally {
  await browser.close()
}
console.log('OK: Past scans open every search past the newest 20, each once, and a failed read can be tried again (all calls stubbed)')
