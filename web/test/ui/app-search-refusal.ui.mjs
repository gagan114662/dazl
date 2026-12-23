// Rendered check, fully stubbed (no server, db, network or key). Run: cd web && NODE_PATH=<dir with esbuild and playwright> node test/ui/app-search-refusal.ui.mjs
// GetFoolish/dazl-qa#2 and #6: the small search box Leads keeps where the home page site is not in front of the app
// (app/app/leads/app-search-start.tsx). A refused search shows the refusal notice OUTSIDE the search form: the notice's
// password step is a form of its own, and inside the search form its submit would start the search again and remount
// the notice. Asserts: no form inside a form; submitting the password posts /api/auth/reauth once and /api/scan not
// again; the notice stays and moves on to Link Google; a bare code shows its sentence and a next step that focuses
// the field (or, for what you sell, opens Settings where it is saved). SKIP (exit 0) without esbuild/playwright.
// Since 94bc2f43 the box asks only who to reach: what you sell is the account's saved line (GET /api/settings/profile,
// stubbed here as saved), sent with the search; an account with none saved is offered the setup, and Home asks it in its conversation (#2552).
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const require = createRequire(import.meta.url)
let esbuild, chromium
try { esbuild = require('esbuild'); ({ chromium } = require('playwright')) } catch (e) { console.log(`SKIP: ${e.message.split('\n')[0]}`); process.exit(0) }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const bundle = await esbuild.build({
  stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'; import AppSearchStart from '@/app/app/leads/app-search-start'
    function Page() { const [pi, setPi] = React.useState({ registered: false, email: 'pat@example.test' }); return <AppSearchStart billing={false} planInterest={pi} onPlanInterest={setPi} /> }
    createRoot(document.getElementById('root')).render(<Page />)`, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error', alias: { '@': root },
  define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' },
})
const js = bundle.outputFiles[0].text
const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
const browser = await chromium.launch(process.env.CHROME_CHANNEL ? { channel: process.env.CHROME_CHANNEL } : {})
async function open(scan) {
  const calls = []; const state = { fresh: false }
  const page = await browser.newPage()
  const errors = []; page.on('pageerror', e => errors.push(String(e))); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()) })
  await page.route('**/*', async route => {
    const u = new URL(route.request().url()); const m = route.request().method()
    if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' })
    if (u.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js })
    if (!u.pathname.startsWith('/api/')) return route.fulfill({ status: 204, body: '' })
    calls.push(`${m} ${u.pathname}`)
    if (u.pathname === '/api/scan') return json(route, scan.body, scan.status)
    if (u.pathname === '/api/settings/profile') return json(route, { sells: 'Booking software for clinics', website: '' })
    if (u.pathname === '/api/auth/email') return json(route, { verified: true, google: false, email: 'pat@example.test' })
    if (u.pathname === '/api/auth/reauth') { if (m === 'POST') state.fresh = true; return json(route, { fresh: state.fresh }) }
    return json(route, {}, 404)
  })
  await page.goto('http://dazl.test/app/leads')
  await page.locator('#app-search-query').fill('Clinics that just opened a second site')
  const start = page.getByRole('button', { name: 'Start search' })
  await start.waitFor()
  await page.waitForFunction(() => !document.querySelector('form#new-search button')?.disabled, null, { timeout: 10000 }) // the saved line is read first
  await start.click()
  return { page, calls, errors }
}
const posts = (calls, p) => calls.filter(c => c === `POST ${p}`).length

// 1. the free-trial refusal whose control is a form of its own (the password step)
{
  const { page, calls, errors } = await open({ status: 402, body: { error: 'trial_unavailable', reason: 'google_required' } })
  const notice = page.getByTestId('trial-refusal-notice')
  await notice.getByText(/First confirm it is you: enter your password\./).waitFor({ timeout: 10000 })
  assert.equal(await page.locator('form form').count(), 0, 'no form inside a form')
  assert.equal(await page.locator('form#new-search [data-testid="trial-refusal-notice"]').count(), 0, 'the notice is outside the search form')
  assert.deepEqual(errors.filter(e => /cannot (be a descendant|contain a nested)|validateDOMNesting|hydration/i.test(e)), [], 'React reports no invalid nesting')
  assert.equal(posts(calls, '/api/scan'), 1)
  await page.locator('#trial-reauth-password').fill('a strong password 4')
  await page.locator('#trial-reauth-password').press('Enter')
  await notice.getByRole('link', { name: 'Link Google' }).waitFor({ timeout: 10000 })
  await page.waitForTimeout(500)
  assert.equal(posts(calls, '/api/auth/reauth'), 1, 'the password was posted once')
  assert.equal(posts(calls, '/api/scan'), 1, 'submitting the password did not start the search again')
  assert.equal(await notice.count(), 1, 'the notice stays')
  assert.match(await notice.getByRole('link', { name: 'Link Google' }).getAttribute('href'), /^\/api\/auth\/google\?/)
  assert.equal(await page.locator('#app-search-query').inputValue(), 'Clinics that just opened a second site', 'what was typed is kept')
  if (process.env.SHOT_A) await page.screenshot({ path: process.env.SHOT_A, fullPage: true })
  await page.close()
}
// 2. a refusal nothing can change: the plans box, pressed without starting a search
{
  const { page, calls } = await open({ status: 402, body: { error: 'trial_exhausted', reason: 'account_cap', used: 3 } })
  const refused = page.getByTestId('search-refused')
  await refused.getByText(/Your free searches are used up\./).waitFor({ timeout: 10000 })
  assert.equal(await page.locator('form#new-search [data-testid="search-refused"]').count(), 0)
  assert.equal(await refused.getByTestId('plan-interest').count(), 1, 'the plans box follows the sentence')
  await refused.getByRole('button', { name: 'Email me when plans open' }).click()
  await page.waitForTimeout(500)
  assert.equal(posts(calls, '/api/scan'), 1, 'pressing the plans button did not start the search again')
  await page.close()
}
// 3. a bare code: its sentence, and a next step that puts the cursor in the field to change. What you sell is no longer a
//    field here (94bc2f43): its step opens Settings at the account section, where the line is saved (SELLS_SETTINGS_HREF).
for (const [body, status, say, label, field] of [
  [{ error: 'offer_conflict', stated: null, saved: '', incomplete: true }, 409, /what you sell/i, 'Say what you sell', '/app/settings#account'],
  [{ error: 'budget_unknown' }, 503, /spend limit/i, 'Change the search', 'app-search-query'],
]) {
  const { page, calls } = await open({ status, body })
  const refused = page.getByTestId('search-refused')
  await refused.getByText(say).first().waitFor({ timeout: 10000 })
  assert.doesNotMatch(await refused.innerText(), /offer_conflict|budget_unknown|^The search did not start\. Try again\.$/)
  assert.equal(posts(calls, '/api/scan'), 1)
  await refused.getByRole('button', { name: label }).click()
  if (field.startsWith('/')) {
    await page.waitForURL(u => new URL(u).pathname + new URL(u).hash === field, { timeout: 10000 })
    assert.equal(posts(calls, '/api/scan'), 1, `${label} did not start the search again`)
  } else {
    assert.equal(await page.evaluate(() => document.activeElement?.id), field, `${label} focuses the field`)
    assert.equal(posts(calls, '/api/scan'), 1, `${label} did not start the search again`)
  }
  await page.close()
}
// 4. a conflict fixed elsewhere: a link to that page
{
  const { page } = await open({ status: 400, body: { error: 'profile_lossy', message: 'Part of this profile would be cut or ignored. Fix the listed fields - nothing was dropped silently.' } })
  const refused = page.getByTestId('search-refused')
  await refused.getByText(/Part of this profile would be cut or ignored/).waitFor({ timeout: 10000 })
  assert.equal(await refused.getByRole('link', { name: 'Open your business profile' }).getAttribute('href'), '/app/business')
  await page.close()
}
await browser.close()
console.log('OK: the refusal is outside the search form; the password step posts reauth once and never /api/scan again; the notice stays; each bare code has its sentence and a working next step (all calls stubbed)')
