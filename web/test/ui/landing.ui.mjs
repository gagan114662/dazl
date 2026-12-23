// Rendered check for the marketing homepage. NOT part of `npm test`.
// Run:  cd web && npm run build && node test/ui/landing.ui.mjs   (SHOTS=<dir> also saves desktop + mobile screenshots)
// Real production build, throwaway database, server under test/helpers/net-fence.ts; signed out; every /api/* call
// answered from a stub and off-host requests aborted. It proves, on the rendered page:
//   1. one promise with a dated primary source, a sample email, one "Start free" (Google or email) and a secondary "See how it works";
//   2. the demo plays the flow (five businesses in five countries, picked by chips or one per loop): the ask typed
//      (who to reach, no cursor: the box is not an input, #1705), the four checks tick, "3 leads ready" (2 more set
//      aside) with 3 lead cards (name, title, company, fit pill, quoted signal with date), then a Play card "Saved as
//      a Play" (no repeat promise, #1713); the demo is labelled as an illustrative example;
//   3. the 3 steps, the proof strip, pricing and footer are there;
//   4. none of the old page is left: no FIND/VERIFY/REVIEW/SEND tabs, monospace, "Illustration only", BYOK or trial
//      scans in the hero, or "site blocked our check"; no horizontal scroll at 390px.
// Exit 1 on a failed expectation. Missing playwright or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes it exit 0).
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
try { ({ chromium } = require('playwright')) } catch (e) { notRun(e.message.split('\n')[0]) }
if (!existsSync(path.join(dir, '.next/BUILD_ID'))) notRun('no production build (run npm run build first)')
const tmp = mkdtempSync(path.join(tmpdir(), 'dazl-landing-')); const DB = path.join(tmp, 'app.db')
const port = pickUiPort(); const base = `http://127.0.0.1:${port}`
const srv = spawn(process.execPath, [require.resolve('next/dist/bin/next'), 'start', '-p', String(port), '-H', '127.0.0.1'], { cwd: dir, env: { PATH: process.env.PATH, DB_PATH: DB, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0', NODE_OPTIONS: `--experimental-strip-types --import ${path.join(dir, 'test/helpers/net-fence.ts')}` }, stdio: 'ignore' })
for (let i = 0; i < 150; i++) { try { await fetch(base + '/sign-in'); break } catch { await new Promise(r => setTimeout(r, 200)) } }

const b = await chromium.launch()
try {
  for (const [kind, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 390, height: 844 }]]) {
    const ctx = await b.newContext({ viewport })
    await ctx.route('**/*', route => { const u = new URL(route.request().url()); if (u.origin !== base) return route.abort(); if (u.pathname.startsWith('/api/')) return route.fulfill({ status: 404, body: '{}' }); return route.continue() })
    const page = await ctx.newPage()
    await page.goto(base + '/', { waitUntil: 'networkidle' })
    // A client transition can retain the inactive sign-in tree under display:none.
    const main = page.getByRole('main')
    // 1. Hero.
    const hero = main.locator('section').first()
    assert.equal(await page.locator('h1').count(), 1)
    assert.match(await hero.locator('h1').innerText(), /leads/i)
    assert.match(await hero.innerText(), /Share your website or describe your business\./)
    assert.equal(await page.getByTestId('hero-cta').count(), 1)
    assert.equal(await page.getByRole('navigation', { name: 'Main', exact: true }).getByText('Sign in').getAttribute('href'), '/sign-in')
    const headingStyle = await hero.locator('h1').evaluate(el => {
      const heading = getComputedStyle(el)
      return { size: parseFloat(heading.fontSize), font: heading.fontFamily }
    })
    assert.ok(headingStyle.size >= (kind === 'mobile' ? 42 : 75) && /Dazl Display/.test(headingStyle.font), 'the landing stylesheet must apply, not just load')
    const alignment = await hero.getByRole('link', {name: 'See how it works'}).evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      const text = range.getBoundingClientRect(), link = el.getBoundingClientRect()
      return Math.abs(text.y + text.height / 2 - link.y - link.height / 2)
    })
    assert.ok(alignment < 3, 'secondary action text is centered in its touch target')
    const intro = hero.getByRole('textbox', { name: 'Website or business description' })
    const proceed = hero.getByRole('button', { name: 'Continue to sign up' })
    await intro.fill('ftp://example.com')
    await proceed.click()
    await hero.getByRole('alert').waitFor({ state: 'visible' })
    assert.equal(page.url(), base + '/')
    await intro.fill('')
    const example = main.locator('figure#examples')
    await example.scrollIntoViewIfNeeded()
    const previous = example.getByRole('button', { name: 'Previous example' })
    const next = example.getByRole('button', { name: 'Next example' })
    const email = example.getByRole('button', { name: /sample email/i })
    const citation = example.getByRole('link', { name: /source/i })
    assert.match(await example.innerText(), /Example/i)
    await example.locator('img').evaluate(el => el.decode())
    assert.equal(await example.locator('img').evaluate(el => el.complete && el.naturalWidth > 600), true)
    assert.equal(await example.locator('time').getAttribute('datetime'), '2026-12-09')
    await previous.click()
    for (const [site, day, cue] of [['www.anthropic.com', '2026-05-27', 'Milan'], ['newsroom.fedex.com', '2026-12-09', 'Silesia'], ['www.apple.com', '2026-08-13', 'Houston']]) {
      assert.equal(new URL(await citation.getAttribute('href')).hostname, site)
      assert.equal(await example.locator('time').getAttribute('datetime'), day)
      assert.equal(await email.getAttribute('aria-expanded'), 'false')
      await email.click()
      const back = example.getByRole('button', { name: 'Back to quote', exact: true })
      assert.equal(await back.count(), 1, 'Return control must be accessible by its visible name')
      assert.equal(await back.getAttribute('aria-expanded'), 'true')
      assert.equal(await email.count(), 0)
      assert.ok((await example.locator('[aria-live] p').innerText()).includes(cue))
      await back.press('Enter')
      assert.equal(await email.getAttribute('aria-expanded'), 'false')
      assert.equal(await example.locator('blockquote').isVisible(), true)
      await email.click()
      await next.press('Enter')
    }
    await previous.press('Space')
    assert.equal(await example.locator('time').getAttribute('datetime'), '2026-08-13')
    await next.click()
    await example.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
    for (const item of [previous, next, email, citation, example.locator('time'), example.locator('blockquote')]) {
      const box = await item.boundingBox()
      assert.ok(box && box.width && box.height && box.y >= 0 && box.y + box.height <= viewport.height, 'example fits after scrolling')
    }
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(500)
    const url = new URL(await citation.getAttribute('href'))
    assert.equal(url.protocol, 'https:')
    assert.equal(url.hostname, 'www.anthropic.com')
    assert.equal(url.pathname, '/news/milan-office-opening')
    assert.equal(await example.locator('time').getAttribute('datetime'), '2026-05-27')
    assert.match(await example.locator('blockquote').innerText(), /Anthropic will open a new office in Milan/)
    for (const item of [intro, proceed, page.getByTestId('hero-cta')]) {
      const box = await item.boundingBox()
      assert.ok(box && box.width && box.height && box.y >= 0 && box.y + box.height <= viewport.height, `visible before scrolling (${kind})`)
    }
    const starts = main.getByRole('link', { name: 'Start free', exact: true })
    assert.equal(await starts.evaluateAll(nodes => nodes.filter(n => n.getBoundingClientRect().top < innerHeight).length), 1)
    const cta = page.getByTestId('hero-cta')
    assert.equal(await cta.innerText(), 'Start free')
    assert.ok(await starts.count() >= 2, 'start free is available in the header and pricing section')
    for (const link of await starts.all()) assert.equal(await link.getAttribute('href'), '/sign-up', '#2165 every Start free offers Google and email')
    assert.equal(await page.getByRole('link', { name: 'See how it works' }).getAttribute('href'), '#how')
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${kind}-hero.png`) })
    // 2. The demo plays through to the live Play.
    const demo = page.getByTestId('landing-demo')
    assert.equal(await demo.count(), 0, 'no hidden walkthrough cycling before it is opened')
    const walkthrough = page.getByText('Explore five example searches', { exact: true })
    await walkthrough.click()
    await demo.waitFor({state: 'visible'})
    await page.getByTestId('demo-chips').getByRole('button', { name: 'Dental · New York' }).click()
    await page.waitForFunction(() => document.querySelector('[data-testid=landing-demo]')?.getAttribute('data-step') === 'checks', null, { timeout: 10000 })
    assert.match(await demo.innerText(), /Dental practices in New York opening a new location/, 'the first business\'s ask is typed (a local business, #1428; the ask, not a website, #1705)')
    await page.waitForFunction(() => document.querySelector('[data-testid=landing-demo]')?.getAttribute('data-step') === 'live', null, { timeout: 15000 })
    const dt = await demo.innerText()
    for (const c of ['Working out your profile', 'Searching hiring & funding news', 'Checking evidence', 'Finding the person to contact', '3 leads ready', '2 more set aside for you to check', 'Saved as a Play']) assert.ok(dt.includes(c), c)
    assert.equal(await demo.locator('[data-state=done]').count(), 4, 'all four checks ticked')
    assert.equal(await page.getByTestId('demo-label').innerText(), 'Illustrative example', 'the demo says it is an example, on screen (#1705)')
    assert.match(await demo.getAttribute('aria-label'), /^Illustrative example/, 'and to screen readers')
    const leads = demo.getByTestId('demo-lead'); assert.equal(await leads.count(), 3)
    for (let i = 0; i < 3; i++) {
      assert.match(await leads.nth(i).innerText(), /^[A-Z]{2}\n.+ .+ · .+\n?(Strong|Good) fit\n?“.+”/s, 'name, title · company, fit pill, quoted line')
      assert.match(await leads.nth(i).getByTestId('demo-evidence').innerText(), /^\S+\.example\s+\d{1,2} \w{3} 2026\s+✓ Company and date checked$/, 'source, date and the checked mark')
    }
    assert.match(await page.locator('main').innerText(), /You approve every email/)
    assert.match(await page.locator('main').innerText(), /Autopilot is not available during the beta\./)
    await demo.scrollIntoViewIfNeeded(); await page.waitForTimeout(600)
    // Any business, any country: five very different businesses to pick from; picking one replays the run for it.
    assert.deepEqual(await page.getByTestId('demo-chips').getByRole('button').allTextContents(), ['Dental · New York', 'B2B SaaS · London', 'Marketing agency · Toronto', 'Commercial cleaning · Austin', 'Logistics · Dubai'])
    await page.getByTestId('demo-chips').getByRole('button', { name: 'Logistics · Dubai' }).click()
    assert.equal(await page.getByTestId('demo-scenario').getAttribute('data-scenario'), 'logistics-dubai')
    assert.equal(await page.getByTestId('demo-chips').getByRole('button', { name: 'Logistics · Dubai' }).getAttribute('aria-pressed'), 'true')
    await page.waitForFunction(() => document.querySelector('[data-testid=landing-demo]')?.getAttribute('data-step') === 'live', null, { timeout: 15000 })
    assert.match(await demo.innerText(), /UAE retailers and e-commerce brands scaling deliveries[\s\S]*Desert Bloom Home/)
    await page.waitForTimeout(600)
    if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${kind}-demo.png`) })
    await walkthrough.click()
    await demo.waitFor({ state: 'detached' })
    // 3. Steps, proof, pricing, footer.
    assert.deepEqual((await page.getByTestId('step').locator('h3').allInnerTexts()), ['Tell us about your business', 'Get leads with their proof', 'Approve and send'])
    assert.match(await page.getByTestId('proof').innerText(), /Quoted and linked[\s\S]*Company and date checked/)
    // Every proof heading and body stays inside the card's padded content box (Instinct #338, 390px): element bounds,
    // not only the document width.
    const inside = await page.getByTestId('proof').locator('.lp-card').evaluate(card => {
      const cs = getComputedStyle(card), r = card.getBoundingClientRect()
      const left = r.left + parseFloat(cs.paddingLeft) - 0.5, right = r.right - parseFloat(cs.paddingRight) + 0.5
      return [...card.querySelectorAll('*')].filter(n => { const b = n.getBoundingClientRect(); return b.width > 0 && (b.left < left || b.right > right || n.scrollWidth > n.clientWidth + 1) }).map(n => n.textContent.slice(0, 40))
    })
    assert.deepEqual(inside, [], `proof text stays inside its card (${kind})`)
    if (process.env.SHOTS) await page.getByTestId('proof').screenshot({ path: path.join(process.env.SHOTS, `${kind}-proof.png`) })
    assert.match(await page.locator('#pricing').innerText(), /Free during the beta[\s\S]*Your account will never switch to a paid plan automatically\.[\s\S]*You approve every one/)
    // #1705: pricing says starting needs no card and no AI key, and that a dollar amount on a free run is dazl's cost.
    assert.match(await page.locator('#pricing').innerText(), /No card and no AI key needed to start[\s\S]*paid by dazl, not a charge to you/)
    assert.match(await page.locator('#pricing').innerText(), /Made for any business, anywhere\. What it finds depends on the public evidence available for your market\./)
    assert.doesNotMatch(await page.locator('#pricing').innerText(), /\$\d|Pro\b|own (AI )?key|Fair-use/i, 'free beta only (#1428)')
    assert.match(await page.locator('footer').innerText(), /Terms[\s\S]*Privacy[\s\S]*Contact[\s\S]*support@dazl\.ai/)
    // #1705: on mobile the header has a menu reaching How it works and Pricing (desktop keeps the inline links).
    if (kind === 'mobile') {
      const menu = page.getByTestId('mobile-nav')
      assert.ok(await menu.isVisible(), 'the mobile menu control is visible')
      await menu.locator('summary').click()
      assert.ok(await menu.getByRole('link', { name: 'How it works' }).isVisible(), 'How it works reachable from the mobile menu')
      await menu.getByRole('link', { name: 'Pricing' }).click()
      assert.ok(await page.locator('#pricing .lp-card').first().isVisible(), 'Pricing navigates to the pricing section')
      // #1705 follow-up: the panel closes after a link is tapped.
      assert.equal(await menu.evaluate(el => el.open), false, 'the menu closes after a link tap')
      // Quest review on PR #1751: the same holds when the landing page is reached through a client-side
      // transition (the logo link on /sign-in), where a page-level inline script never executes. Fails on
      // head 587692234 (handler attaches only on full loads); passes with the LandingMenu client component.
      await page.goto(base + '/sign-in', { waitUntil: 'networkidle' })
      await page.evaluate(() => { window.__clientNavMarker = 'same-document' })
      await page.locator('a[href="/"]').first().click()
      await page.getByTestId('mobile-nav').waitFor({ state: 'visible' })
      assert.equal(await page.evaluate(() => window.__clientNavMarker), 'same-document', 'arrived via a client-side transition, not a reload')
      const menu2 = page.getByTestId('mobile-nav')
      await menu2.locator('summary').click()
      assert.ok(await menu2.evaluate(el => el.open), 'the menu opens on the client-navigated visit')
      await menu2.getByRole('link', { name: 'Pricing' }).click()
      await page.waitForTimeout(300)
      assert.equal(await menu2.evaluate(el => el.open), false, 'the menu closes after a link tap on the client-navigated visit')
      assert.equal(new URL(page.url()).hash, '#pricing', 'and still navigates to the section')
    } else {
      assert.ok(!(await page.getByTestId('mobile-nav').isVisible()), 'no mobile menu on desktop')
    }
    // 4. Nothing of the old page.
    assert.equal(await main.count(), 1, 'exactly one accessible main after navigation')
    assert.equal(await page.locator('main:visible').count(), 1, 'no second page is visible')
    assert.match(await main.locator('h1').innerText(), /leads/i)
    const all = await main.innerText()
    for (const gone of [/Illustration only/i, /site blocked/i, /BYOK/, /\bFIND\b|\bVERIFY\b/]) assert.doesNotMatch(all, gone, String(gone))
    assert.doesNotMatch(await hero.innerText(), /trial scan|own key/i, 'no BYOK or trial scans in the hero')
    assert.equal(await page.locator('main .mono, main .tab, main .badge').count(), 0, 'no monospace tabs or badges')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `no horizontal scroll (${kind})`)
    if (process.env.SHOTS) { await page.locator('#how').scrollIntoViewIfNeeded(); await page.screenshot({ path: path.join(process.env.SHOTS, `${kind}-steps.png`) }); await page.screenshot({ path: path.join(process.env.SHOTS, `${kind}-full.png`), fullPage: true }) }
    const seller = kind === 'mobile' ? 'studio.example' : 'Sales training and coaching for B2B teams'
    await intro.fill(seller)
    await Promise.all([page.waitForURL(url => url.pathname === '/sign-up'), proceed.click()])
    assert.equal(new URL(page.url()).search, '', 'seller text stays out of the sign-up URL')
    const signup = page.getByTestId('sign-up-form')
    await signup.waitFor({ state: 'visible' })
    assert.equal(await signup.getAttribute('action'), '/api/auth/signup')
    assert.equal(await signup.getByLabel('Email', { exact: true }).isVisible(), true)
    const google = page.getByTestId('google-primary')
    assert.equal(await google.getAttribute('href'), '/api/auth/google')
    assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('dazl:landing-introduction')).text), seller)
    if (kind === 'mobile') {
      // The email path still requires confirmation. Intercept this local test's request before any mail is sent.
      let sent
      await page.route('**/api/auth/signup', route => {
        sent = route.request().postDataJSON()
        return route.fulfill({ json: { check_email: true } })
      })
      await signup.getByLabel('Your name').fill('Alex')
      await signup.getByLabel('Email', { exact: true }).fill('seller@example.test')
      await signup.getByLabel('Password', { exact: true }).fill('Example12345')
      await signup.getByRole('button', { name: 'Create your account' }).click()
      await page.getByRole('heading', { name: 'Check your email' }).waitFor()
      assert.equal(sent.email, 'seller@example.test')
      assert.equal(JSON.stringify(sent).includes(seller), false, 'the introduction is not submitted during email sign-up')
      assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('dazl:landing-introduction')).text), seller)
      await page.goto(base + '/sign-up', { waitUntil: 'networkidle' })
    }
    await page.route(url => url.pathname === '/api/auth/google', route => route.fulfill({ contentType: 'text/html', body: 'Sign in' }))
    await Promise.all([page.waitForURL(url => url.pathname === '/api/auth/google'), google.click()])
    assert.equal(new URL(page.url()).search, '', 'seller text stays out of OAuth')
    assert.equal(await page.evaluate(() => JSON.parse(sessionStorage.getItem('dazl:landing-introduction')).text), seller)
    await ctx.close()
  }
  console.log('landing UI check passed: sourced example + one Start free (Google or email) + See how it works; demo types the ask, ticks 4 checks, 3 ready leads (2 held) with 3 cards, labelled as an example, Play saved without a repeat promise; 3 steps, proof, pricing, footer; mobile header menu; old tabs/monospace/disclaimer/BYOK gone; no horizontal scroll at 390px')
} finally {
  await b.close(); srv.kill(); rmSync(tmp, { recursive: true, force: true })
}
