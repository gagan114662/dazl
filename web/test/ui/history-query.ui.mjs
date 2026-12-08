// Rendered check, fully stubbed (no server, db, network or key). Run: cd web && NODE_PATH=<dir with esbuild and playwright> node test/ui/history-query.ui.mjs
// Live acceptance finding: opening the NYC scan from history left the LAST (London) query in the top input while showing the
// NYC profile and results. Leads has no input now (GetFoolish/dazl-qa#6: searches are typed on the home page), so this pins what
// remains of it: the last scan's profile never replaces the viewed scan's, and viewing starts nothing. SKIP (exit 0) without esbuild/playwright.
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
  // process.env as a whole object: Leads links through next/link (app/app/ui/go-link.tsx), whose client runtime reads
  // process.env.__NEXT_* values the single-key defines miss; a bare `process` reference throws in the browser.
  define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' },
  plugins: [{ name: 'node-shims', setup(b) { b.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'crypto-shim', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export const createHash = () => ({ update() { return this }, digest() { return "shim" } }); export const randomBytes = () => { throw new Error("crypto-shim: randomBytes must never execute in a browser fixture - bundling only") }', loader: 'js' })) } }],
})
const js = bundle.outputFiles[0].text
const NYC = 'Find independent NYC dental practices that opened in the past 90 days'
const LONDON = 'Find London seed-funded companies hiring sales'
const ICP = { summary: 'NYC dental practices', who: ['Practice manager'], industries: [], sizes: [], where: ['New York'], signals: [], exclude: [], window_days: 90 }
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const browser = await chromium.launch()
// Both response orders: /api/scan/latest ("restore the last profile", London) racing the viewed job's status (NYC).
for (const [label, latestMs, statusMs] of [['latest slow (1000ms), status fast', 1000, 0], ['status slow (1000ms), latest fast', 0, 1000], ['both immediate', 0, 0]]) {
  const calls = []
  const page = await browser.newPage()
  await page.route('**/*', async route => {
    const u = new URL(route.request().url()); const m = route.request().method()
    if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' })
    if (u.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js })
    if (!u.pathname.startsWith('/api/')) return route.fulfill({ status: 204, body: '' })
    calls.push(`${m} ${u.pathname}`)
    if (u.pathname === '/api/scan/status') { await sleep(statusMs); return json(route, { status: 'done', lead_count: 0, query: NYC, icp: ICP, icp_source: 'user', attempts: 1, max_attempts: 3 }) }
    if (u.pathname === '/api/leads') return json(route, { leads: [], hidden_count: 0 })
    if (u.pathname === '/api/scan/latest') { await sleep(latestMs); return json(route, { query: LONDON, icp: { ...ICP, summary: 'London seed companies', where: ['London'] }, icp_source: 'user' }) }
    if (u.pathname === '/api/scan/jobs') return json(route, { jobs: [] })
    return json(route, {}, 404)
  })
  await page.goto(`http://dazl.test/app/leads?job_id=${'c'.repeat(24)}`)
  await page.getByText(/Profile used: NYC dental practices/).waitFor({ timeout: 10000 })
  await page.waitForTimeout(1600) // past the slower response
  assert.equal(await page.getByText(/London seed companies/).count(), 0, `[${label}] the London profile must not replace the viewed NYC profile`)
  assert.equal(await page.getByText(/Profile used: NYC dental practices/).count(), 1, `[${label}] viewed profile still shown`)
  assert.deepEqual(calls.filter(c => !c.startsWith('GET')), [], `[${label}] viewing a past scan starts nothing`)
  await page.close()
}
await browser.close()
console.log("OK: in both response orders the viewed scan's query and profile stay (all calls stubbed, nothing started)")
