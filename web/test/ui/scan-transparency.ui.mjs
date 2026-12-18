// Rendered check for the scan-status transparency slice: the scan view shows THIS scan's provider
// failures (rejected / rate-limited keys), and an honest "not recorded" notice when they cannot be known.
// Cost lines: 8ce504d2 removed every cost line from the customer's scan view (owner decision; the unit tests were moved
// to assert their absence in dea8308e), so this harness now proves on real route bytes that no cost, per-lead cost or
// "no leads shown" ratio is rendered, with the leads list read and with it unreadable. NOT part of `npm test` (needs a browser).
// Run:  cd web && NODE_PATH=<dir with esbuild and playwright> node test/ui/scan-transparency.ui.mjs
// Bundles the real LeadsClient page, renders it in headless Chromium, and serves THE REAL STATUS
// ROUTE'S serialized responses (produced by test/helpers/scan-transparency-fixture.mts against a
// seeded store) - the API-to-UI data path is the actual one, not a hand-written stub that can
// drift from the API. No server, no network, no key. Exit 1 on failure; exit 0 with SKIP when
// esbuild/playwright/chromium are not installed.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import assert from 'node:assert/strict'
const require = createRequire(import.meta.url)
let esbuild, chromium
try { esbuild = require('esbuild'); ({ chromium } = require('playwright')) } catch (e) { console.log(`SKIP: ${e.message.split('\n')[0]} (set NODE_PATH to a folder with esbuild and playwright)`); process.exit(0) }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Real route output: seed the fixture store and call the actual GET handler (child process needs
// the route loader that maps next/server and @/ outside Next).
const out = execFileSync(process.execPath, [
  '--experimental-strip-types', '--import', './test/helpers/net-fence.ts',
  '--loader', './test/helpers/tenant-route-loader.mjs',
  './test/helpers/scan-transparency-fixture.mts',
], { cwd: root, encoding: 'utf8', timeout: 60000 })
const fixture = JSON.parse(out)
assert.equal(fixture.a.status, 200, 'fixture route call A succeeded')
assert.equal(fixture.b.status, 200, 'fixture route call B succeeded')

const bundle = await esbuild.build({
  stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; import LeadsClient from '@/app/app/leads/leads-client'; createRoot(document.getElementById('root')).render(<LeadsClient />)`, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error',
  alias: { '@': root },
  // process.env as a whole object: Leads links through next/link (app/app/ui/go-link.tsx), whose client runtime reads
  // process.env.__NEXT_* values the single-key defines miss; a bare `process` reference throws in the browser.
  plugins: [{ name: 'node-shims', setup(b) { b.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'crypto-shim', namespace: 'shim' })); b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({ contents: 'export const createHash = () => ({ update() { return this }, digest() { return "shim" } }); export const randomBytes = (n) => ({ toString: () => "shim".repeat(n).slice(0, n) })', loader: 'js' })) } }], define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' }, external: [],
})
const js = bundle.outputFiles[0].text

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const serve = async (statusBody, leadsBody = fixture.leads_a.body) => {
  // The app rejects a status or list for a different search. Use the actual
  // tenant's deep link for each fixture, including tenant B's empty results.
  const job = statusBody.job_id
  assert.match(job, /^[a-f0-9]{24}$/)
  if (leadsBody !== null) assert.equal(leadsBody.job_id, job)
  const browser = await chromium.launch()
  const page = await browser.newPage()
  await page.route('**/*', async route => {
    const u = new URL(route.request().url())
    if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>` })
    if (u.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js })
    if (!u.pathname.startsWith('/api/')) return route.fulfill({ status: 204, body: '' })
    if (u.pathname === '/api/scan/status') return json(route, statusBody)
    if (u.pathname === '/api/leads') return leadsBody === null ? json(route, { error: 'boom' }, 500) : json(route, leadsBody)
    if (u.pathname === '/api/scan/jobs') return json(route, { jobs: [] })
    if (u.pathname === '/api/leads/play-research') return json(route, { job_id: job, research: [] })   // the real route's shape for a job with no saved research
    return json(route, {}, 404)
  })
  await page.goto(`http://dazl.test/app/leads?job_id=${job}`)
  return { browser, page }
}

// 1) Real tenant-A response: provider failures of THIS scan visible with the fix pointer, no lookup text.
{
  const { browser, page } = await serve(fixture.a.body)
  const issues = page.getByTestId('scan-provider-issues')
  await issues.waitFor({ timeout: 10000 })
  const issueText = await issues.innerText()
  assert.match(issueText, /Apollo could not be used in this scan: the saved key was rejected/)
  assert.match(issueText, /Settings > Enrichment/)
  assert.match(issueText, /Apollo rate limit reached during this scan \(1 lookup affected\)/)
  assert.match(issueText, /People Data Labs rate limit reached during this scan \(1 lookup affected\)/)
  assert.ok(!/Acme|Beta|Gamma|org /.test(issueText), 'no lookup text in the notice')

  // No cost line (8ce504d2): the real route still carries the model cost, and the page shows none of it, with the list read.
  await page.getByText('Northwind Dental').first().waitFor({ timeout: 10000 })
  await page.waitForTimeout(500)
  assert.equal(await page.getByTestId('scan-cost-per-pass').count(), 0, 'no per-lead cost line')
  assert.equal(await page.getByTestId('scan-cost').count(), 0, 'no cost line')
  assert.ok(!/Model cost per lead|\$0\.11|across 4 leads shown/.test(await page.locator('body').innerText()), 'no cost figure anywhere on the page')
  // Representative populated path: the 4 leads of this scan are actually listed.
  assert.equal(fixture.leads_a.body.leads.length, 4)
  assert.equal(fixture.leads_a.body.job_id, fixture.a.body.job_id)
  const bodyText = await page.locator('body').innerText()
  assert.match(bodyText, /Northwind Dental/)
  assert.match(bodyText, /Harbor Optics/)
  assert.ok(!/finished with no leads/.test(bodyText), 'lead_count 4 must not render the empty-scan text')
  await issues.screenshot({ path: (process.env.SHOT_A || '/tmp/scan-transparency-issues-and-perpass.png').replace('.png', '-issues.png') })
  await page.screenshot({ path: (process.env.SHOT_A || '/tmp/scan-transparency-issues-and-perpass.png').replace('.png', '-page.png'), fullPage: true })
  await browser.close()
}

// 2) Real tenant-B responses: no leads shown -> its own issue still shown, and no cost or ratio line of any kind.
{
  const { browser, page } = await serve(fixture.b.body, fixture.leads_b.body)
  const issues = page.getByTestId('scan-provider-issues')
  await issues.waitFor({ timeout: 10000 })
  assert.match(await issues.innerText(), /Apollo could not be used in this scan/)
  await page.waitForTimeout(500)
  assert.equal(await page.getByTestId('scan-cost-per-pass').count(), 0, 'no per-lead cost line')
  assert.equal(await page.getByTestId('scan-cost').count(), 0, 'no cost line')
  assert.ok(!/No per-lead cost to show|\$0\.23/.test(await page.locator('body').innerText()), 'no cost figure anywhere on the page')
  await issues.screenshot({ path: (process.env.SHOT_B || '/tmp/scan-transparency-zero-pass.png').replace('.png', '-issues.png') })
  await browser.close()
}

// 2b) #1122: the leads list could not be read (500) on a done scan with model cost: nothing ever says "no leads shown" or
//     divides by 0. The provider notice shows the status was read and rendered before the page is checked.
{
  const { browser, page } = await serve(fixture.a.body, null)
  await page.getByTestId('scan-provider-issues').waitFor({ timeout: 10000 })
  await page.waitForTimeout(1500)
  assert.equal(await page.getByTestId('scan-cost-per-pass').count(), 0, 'no per-lead line without a read leads list')
  const bodyText = await page.locator('body').innerText()
  assert.ok(!/no leads shown/i.test(bodyText), 'an unread list is never "no leads shown"')
  assert.ok(!/not read/i.test(bodyText), 'no "not read" hedge anywhere on the page')
  assert.ok(!/across 0 leads/.test(bodyText))
  await browser.close()
}

// 3) Same real response with the audit store unreadable (provider_issues null, as the route emits it):
//    renders an explicit not-recorded notice, never an all-clear and never implying provider health.
{
  const { browser, page } = await serve({ ...fixture.a.body, provider_issues: null })
  const unknown = page.getByTestId('scan-provider-issues-unknown')
  await unknown.waitFor({ timeout: 10000 })
  const t = await unknown.innerText()
  assert.match(t, /record of provider calls isn.?t available/)
  assert.match(t, /not an all-clear/)
  assert.equal(await page.getByTestId('scan-provider-issues').count(), 0, 'no fabricated failure list when the record is unreadable')
  await unknown.screenshot({ path: process.env.SHOT_C || '/tmp/scan-transparency-telemetry-unknown.png' })
  await browser.close()
}
console.log('OK: real route bytes render provider failures with fix pointer and honest unavailable states; no cost line is shown on the scan view (8ce504d2)')
