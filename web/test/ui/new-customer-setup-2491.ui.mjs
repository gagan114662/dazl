// Rendered check of the new-customer findings in #2491, fully stubbed (no server, db, network or key).
// Run: cd web && NODE_PATH=<dir with esbuild and playwright> node test/ui/new-customer-setup-2491.ui.mjs
// The real components at 390px: setup accepts and counts a three-sentence description, the first search names a place once
// and says nothing about a website that is not saved; a refused search is still typed on the next page; the "Selling" line
// ends between words; Settings counts a long line instead of cutting it; a confirmed address fills the sign-in form.
// ONLY=<case> runs one case. SKIP (exit 0) without esbuild/playwright.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { join, resolve, dirname } from 'node:path'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const require = createRequire(import.meta.url)
let esbuild, chromium
try { esbuild = require('esbuild'); ({ chromium } = require('playwright')) } catch (e) { console.log(`SKIP: ${e.message.split('\n')[0]}`); process.exit(0) }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const bundle = await esbuild.build({
  stdin: { contents: `import React from 'react'; import { createRoot } from 'react-dom/client'
    import AppSearchStart from '@/app/app/leads/app-search-start'; import HomeSearch from '@/app/app/home-search'
    import Welcome from '@/app/app/welcome/welcome-client'; import Sells from '@/app/app/settings/sells-panel'
    import Verify from '@/app/verify/page'; import SignUp, { SignInForm } from '@/app/sign-up/sign-up-form'
    const at = location.pathname
    const page = at === '/app' ? <HomeSearch /> : at === '/app/leads' ? <AppSearchStart billing={false} planInterest={null} onPlanInterest={() => {}} />
      : at === '/app/welcome' ? <Welcome /> : at === '/app/settings' ? <Sells /> : at === '/verify' ? <Verify /> : at === '/sign-up' ? <SignUp /> : <SignInForm />
    createRoot(document.getElementById('root')).render(page)`, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error', alias: { '@': root },
  define: { 'process.env': '{"NODE_ENV":"development"}', 'process.env.NODE_ENV': '"development"' },
})
const js = bundle.outputFiles[0].text
const css = ['app/app-linear.css', 'app/app/goal-entry.css'].map(f => readFileSync(join(root, f), 'utf8')).join('\n')
const THREE = 'We look after the outside of shops, offices and apartment buildings for owners who do not have their own staff. Our crews work early so nobody is disturbed, and every visit is photographed. Most customers stay with us for years and add more buildings as they grow.'
const CUT = 'Exterior care for shops, offices, schools and apartment buildings on a regular schedule, for property managers, commercial building owners and other hom'
const browser = await chromium.launch({ args: ['--no-sandbox'] })
async function open(path, api = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const page = await context.newPage(); page.setDefaultTimeout(8000)
  const posts = []
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (request.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>svg{width:18px;height:18px}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden}*{box-sizing:border-box}${css}</style></head><body class="app-ui app-shell"><div class="search-home" id="root"></div><script src="/bundle.js"></script></body></html>` })
    if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js })
    if (request.method() === 'POST') posts.push({ path: url.pathname, data: request.postDataJSON() })
    const answer = api[`${request.method()} ${url.pathname}`]
    const { status = 200, body = {} } = typeof answer === 'function' ? answer(request.postDataJSON()) : answer ?? {}
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.goto('http://dazl.test' + path)
  return { page, posts, close: () => context.close() }
}
const refusal = { status: 403, body: { error: 'waiting_list' } }
const profile = { body: { sells: CUT, website: '', skip_kinds: '' } }
const suggestion = { body: { sells: 'Exterior building care', icp: { summary: 'Owners without their own staff.', who: ['Homeowners in Hamilton, Ontario', 'Property managers in Hamilton, Ontario'], industries: [], sizes: [], where: ['Hamilton, Ontario'], signals: [], exclude: [] } } }

const cases = {
  async setup() {
    const { page, posts, close } = await open('/app/welcome', { 'POST /api/scan/icp-from-url': suggestion, 'GET /api/settings/profile': { body: { sells: '', website: '' } }, 'POST /api/settings/profile': d => ({ body: { ...d, ok: true } }), 'POST /api/scan': refusal })
    await page.locator('#welcome-site').fill(THREE)
    assert.match(await page.getByTestId('welcome-count').innerText(), new RegExp(`^${THREE.length} / 600$`))
    await page.getByTestId('welcome-next').click()
    await page.getByTestId('welcome-audience').waitFor()
    assert.equal(posts[0].data.description, THREE)
    const shown = await page.getByTestId('welcome').innerText()
    assert.equal(shown.split('Hamilton').length - 1, 1, shown)
    assert.doesNotMatch(shown, /saved website/)
    assert.match(shown, /What you sell\s+Exterior building care/i)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'setup.png'), fullPage: true })
    await page.getByTestId('welcome-next').click()
    await page.getByTestId('welcome-error').waitFor()
    assert.doesNotMatch(await page.getByTestId('welcome-error').innerText(), /leads are kept/)
    assert.equal(posts.at(-1).data.query, 'Homeowners and Property managers, Hamilton, Ontario')
    await page.goto('http://dazl.test/app/leads')
    await page.waitForFunction(() => document.querySelector('#app-search-query')?.value === 'Homeowners and Property managers, Hamilton, Ontario')
    await close()
  },
  async website() {
    const { page, close } = await open('/app/welcome', { 'POST /api/scan/icp-from-url': suggestion, 'GET /api/settings/profile': { body: { sells: 'x', website: 'https://old.example/' } } })
    await page.locator('#welcome-site').fill('We care for buildings')
    await page.getByTestId('welcome-next').click()
    await page.getByText('Your introduction will replace your saved website, https://old.example/.').waitFor()
    await close()
  },
  async refused() {
    let started = false
    // Home reads each message with POST /api/talk first (#2552); answered as a server with no model, a first message is the search.
    const { page, close } = await open('/app', { 'GET /api/settings/profile': profile, 'POST /api/talk': { status: 503, body: { error: 'no_model' } }, 'POST /api/scan': () => started ? { body: { job_id: 'c'.repeat(24) } } : refusal })
    const start = async name => { await page.waitForFunction(() => !document.querySelector('form#new-search button')?.disabled); await page.getByRole('button', { name }).click() }
    await page.locator('#app-search-query').fill('Clinics that opened a second site')
    await start('Send')
    await page.getByTestId('search-refused').waitFor()
    assert.equal(await page.locator('#app-search-query').inputValue(), 'Clinics that opened a second site')
    await page.locator('#app-search-query').fill('Clinics that opened a third site')
    await page.getByRole('link', { name: 'Open Leads' }).click()
    await page.waitForURL('**/app/leads')
    await page.waitForFunction(() => document.querySelector('#app-search-query')?.value === 'Clinics that opened a third site')
    // a search that starts leaves nothing behind
    started = true; await start('Start search'); await page.waitForURL('**/app/leads?job_id=*'); await page.waitForTimeout(300)
    assert.equal(await page.locator('#app-search-query').inputValue(), '')
    await close()
  },
  async selling() {
    const { page, close } = await open('/app', { 'GET /api/settings/profile': profile })
    const line = page.locator('.search-offer > span'); await line.waitFor()
    const text = (await line.innerText()).replace(/\s+/g, ' ').replace(/^.*Selling · /, '')
    assert.ok(text.endsWith('…') && CUT.startsWith(text.slice(0, -1)) && /[\s,]/.test(CUT[text.length - 1]), text)
    assert.equal(await line.evaluate(e => e.scrollWidth > e.clientWidth), false, 'the browser does not cut it again')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
    if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, 'selling.png') })
    await close()
  },
  async settings() {
    const { page, posts, close } = await open('/app/settings', { 'GET /api/settings/profile': profile })
    const field = page.locator('#settings-sells'); await page.waitForFunction(() => document.querySelector('#settings-sells')?.value)
    await field.fill(''); await field.pressSequentially(THREE)
    assert.equal(await field.inputValue(), THREE, 'nothing is cut while typing')
    assert.equal(await page.getByTestId('settings-sells-count').innerText(), `${THREE.length} / 150`)
    await page.getByRole('button', { name: 'Save' }).click()
    await page.getByText(`What you sell is ${THREE.length} characters. Shorten it to 150 or fewer.`).waitFor()
    assert.equal(posts.length, 0)
    await close()
  },
  async confirmed() {
    const { page, close } = await open('/verify#t=' + 'a'.repeat(64), { 'POST /api/auth/verify': { body: { ok: true, email: 'ann@example.test' } } })
    await page.getByRole('heading', { name: 'Your email is confirmed.' }).waitFor()
    assert.equal(await page.locator('input[name=email]').inputValue(), 'ann@example.test')
    assert.doesNotMatch(page.url(), /ann|#/)
    await close()
  },
  async signup() {
    const { page, close } = await open('/sign-up', { 'POST /api/auth/signup': { body: { ok: true, check_email: true } } })
    await page.locator('input[name=name]').fill('Ann'); await page.locator('input[name=email]').fill('ann@example.test'); await page.locator('input[name=password]').fill('a strong password 4')
    await page.getByRole('button', { name: 'Create your account' }).click()
    await page.getByRole('link', { name: 'Sign in' }).click()
    await page.waitForURL('**/sign-in')
    await page.waitForFunction(() => document.querySelector('input[name=email]')?.value === 'ann@example.test')
    await close()
  },
}
const failures = []
for (const [name, run] of Object.entries(cases)) {
  if (process.env.ONLY && process.env.ONLY !== name) continue
  try { await run(); console.log('ok', name) } catch (e) { failures.push(name); console.log('FAIL', name, String(e.message).slice(0, 400)) }
}
await browser.close()
assert.deepEqual(failures, [])
console.log('OK: new customer setup (all calls stubbed)')
