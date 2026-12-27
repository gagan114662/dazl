// Real signed-in browser, isolated app, simulated inference + search. Exercise the wire, not component internals.
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { loadPlaywright, startServer, newContext } from '../smoke/harness.mjs'
const { chromium } = loadPlaywright()
const server = await startServer()
const job = 'c'.repeat(24)
// The 390px website review cut off the action with this actual audience suggestion.
const siteProfile = {
  summary: 'Dazl sells to businesses that need to find and contact potential customers. They are a fit when public company changes can provide a timely reason to start a conversation.',
  who: ['Businesses seeking new customers', 'Sales and business development teams', 'Agencies and service businesses seeking company leads'],
  where: [],
  signals: ['Hiring push', 'New office opening', 'Factory expansion', 'Facility relocation'],
  exclude: ['Businesses seeking fully automated email sending'],
}
const siteOffer = 'Lead-finding software that helps businesses find prospects, verify public buying signals, and review email drafts.'
let browser
try {
  browser = await chromium.launch({ args: ['--no-sandbox'] })
  const failures = []
  for (const [width, value, isSite] of [[1280, 'I run a bookkeeping firm in Toronto', false], [390, 'studio.example', true], [320, 'I run a translation studio', false], [360, 'I sell translation services', false], [412, 'I sell translation services', false], [768, 'I sell translation services', false], [375, 'I sell translation services', false], [380, 'I sell translation services', false], [384, 'studio.example', true]]) {
    const ctx = await newContext(browser, server)
    const page = await ctx.newPage()
    page.setDefaultTimeout(6000)
    await page.setViewportSize({ width, height: 850 })
    const posts = []
    let delayUsage = false
    let releaseUsage
    const usageGate = new Promise(resolve => { releaseUsage = resolve })
    const local = width === 1280
    const buyer = local ? 'Independent retailers' : 'Publishers'
    const summary = local ? 'Independent retailers need help reconciling daily sales.' : 'Publishers need help translating new releases.'
    const profile = isSite ? siteProfile : {
      summary: width === 360 ? value : summary,
      who: [buyer], where: local ? ['Toronto'] : [], signals: ['Opening a new branch'], exclude: ['Trade associations'],
    }
    let badSave = false, lostSkip = false
    await page.route('**/api/**', async r => {
      const req = r.request(), route = new URL(req.url()).pathname
      const ok = json => r.fulfill({ json })
      if (delayUsage && route === '/api/usage' && req.method() === 'GET') {
        await usageGate
        return ok({ billing_available: true })
      }
      if (req.method() !== 'POST') return ok({})
      const data = req.postDataJSON()
      posts.push({ route, data })
      if (route === '/api/scan/icp-from-url') {
        if (width === 380) return r.fulfill({ status: 503, json: {error:'accounting_pending'} })
        if (width === 384) return ok({free:true, facts:[]})
        if (data.url === 'empty.example') return ok({ icp: {summary: 'Unclear', who: []}, sells: 'Studio' })
        return r.fulfill({ headers: { 'X-Dazl-Search-Workspace': 'smoke-user' }, json: { icp: profile, sells: isSite ? siteOffer : value, ...(isSite ? { source: 'https://studio.example/' } : {}) } })
      }
      if (route === '/api/settings/profile') return ok(badSave ? {} : lostSkip ? { ...data, ok: true, buyer:{...data.buyer,exclude:[]} } : { ...data, ok: true })
      if (route === '/api/scan') {
        if (width === 360) return r.abort()
        if (width === 412) return r.fulfill({ status: 409, json: { error: 'scan_active' } })
        if (width === 768) return r.fulfill({ status: 403, json: { error: 'trial_exhausted', reason: 'account_cap' } })
        return ok({ job_id: job })
      }
      return r.abort()
    })
    await page.route('**/app/leads?*', r => r.fulfill({ contentType: 'text/html', body: 'Search opened' }))
    try {
      await page.goto(server.base + '/app/welcome', { waitUntil: 'networkidle' })
      await page.evaluate(text => sessionStorage.setItem('dazl:landing-introduction', JSON.stringify({text,at:Date.now()})), value)
      delayUsage = width === 768
      await page.goto(server.base + '/app/welcome', { waitUntil: delayUsage ? 'domcontentloaded' : 'networkidle' })
      const input = page.locator('#welcome-form input:visible, #welcome-form textarea:visible')
      const next = page.getByTestId('welcome-next')
      await page.waitForFunction(() => !sessionStorage.getItem('dazl:landing-introduction') && document.querySelector('#welcome-site')?.value)
      assert.equal(await input.count(), 1)
      assert.equal(await input.inputValue(), value)
      assert.equal(await page.evaluate(() => sessionStorage.getItem('dazl:landing-introduction')), null)
      assert.deepEqual(posts, [], 'prefill never starts a model call, save, search or send')
      if (process.env.SHOTS) await page.screenshot({path:join(process.env.SHOTS, `start-${width}.png`)})
      if (width === 320) {
        await input.fill('empty.example'); await next.click()
        await page.getByTestId('welcome-error').and(page.getByRole('alert')).waitFor({timeout:2000})
        assert.equal(await input.inputValue(), 'empty.example'); assert.equal(posts.length, 1); posts.length = 0
      }
      await input.fill(value)
      if (width === 390) await next.evaluate(button => { button.click(); button.click() })
      else await next.click()
      await page.waitForFunction(() => document.querySelector('[data-testid="welcome"]')?.dataset.step !== 'reading')
      assert.equal(posts.length, 1, 'one inference, no save or start before review')
      assert.deepEqual(posts[0].data, isSite ? {url:value} : {description:value})
      if (width === 380 || width === 384) {
        assert.equal(await input.inputValue(),value)
        assert.match(await page.getByTestId('welcome-error').innerText(),width === 380 ? /may have been billed/ : /manually/)
        const manual = page.getByRole('button',{name:'Set up manually'})
        await manual.click()
        await page.waitForURL('**/app/settings#account')
        assert.equal(posts.length,1,'manual setup must not dispatch a second inference, write or search')
        continue
      }
      assert.equal((await next.innerText()).trim(), 'Start search', 'a suggestion is followed by one explicit start action')
      const preview = await page.getByTestId('welcome').innerText()
      for (const group of profile.who) assert.ok(preview.includes(group))
      if (width === 360) assert.equal(preview.split(value).length, 2, 'the introduction is shown once when the summary repeats it')
      if (width === 390) {
        await page.evaluate(() => document.fonts.ready)
        for (const detail of [siteOffer, profile.summary, ...profile.signals, ...profile.exclude]) assert.ok(preview.includes(detail))
        const action = await next.boundingBox()
        const edit = page.getByRole('button', { name: 'Edit search' })
        const editBox = await edit.boundingBox()
        assert.ok(editBox.height >= 44 && action.height >= 44 && editBox.y + editBox.height <= action.y)
        assert.ok(action.y + action.height <= page.viewportSize().height, 'the entire first search action fits below the complete suggestion')
        const change = page.getByRole('button', { name: 'Change introduction' })
        assert.ok((await change.boundingBox()).height >= 44)
        await change.focus()
        await page.keyboard.press('Tab')
        assert.ok(await edit.evaluate(el => el === document.activeElement))
        await page.keyboard.press('Tab')
        assert.ok(await next.evaluate(el => el === document.activeElement))
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),false)
      if (process.env.SHOTS) await page.screenshot({path:join(process.env.SHOTS, `preview-${width}.png`)})
      if (width === 320) {
        badSave = true; await next.click(); await page.getByTestId('welcome-error').and(page.getByRole('alert')).waitFor()
        assert.equal(posts.length, 2, 'invalid save cannot dispatch a search'); badSave = false
        await page.getByRole('button',{name:'Edit search'}).click()
        await page.getByRole('textbox', { name: 'First search', exact: true }).fill('Tour companies\n  in\tPorto')
      }
      if (width === 375) {
        await page.getByRole('button',{name:'Edit search'}).click()
        const field = page.getByRole('textbox', { name: 'First search', exact: true })
        await field.fill('Bookstores in Porto')
        const exclude = page.getByRole('checkbox', {name:/Exclude Trade associations/})
        assert.equal(await exclude.isChecked(),false)
        await exclude.check()
        await field.fill(buyer)
        assert.equal(await page.getByTestId('welcome').getByRole('checkbox').count(),0, 'the original audience restores the original criteria')
        await field.fill('Bookstores in Porto')
        assert.equal(await exclude.isChecked(),false)
        await exclude.check()
        assert.equal(await page.getByRole('checkbox',{name:/Look for Opening/}).isChecked(),false)
        await page.getByRole('button',{name:'Done editing'}).click()
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),false)
        if (process.env.SHOTS) await page.screenshot({path:join(process.env.SHOTS, 'edited-375.png')})
      }
      if (width === 1280) {
        lostSkip = true
        const saved = page.waitForResponse(r=>new URL(r.url()).pathname === '/api/settings/profile' && r.request().method()==='POST')
        await next.click(); await saved
        await page.waitForFunction(()=> document.querySelector('[data-testid="welcome-error"]') || location.pathname === '/app/leads')
        assert.equal(posts.filter(p => p.route==='/api/scan').length,0,'a lost exclusion must block search even with the right summary')
        assert.ok(await page.getByTestId('welcome-error').isVisible())
        lostSkip = false
      }
      if ([360, 412, 768].includes(width)) {
        await next.click()
        await page.getByTestId('welcome-error').waitFor()
        if (width === 768) {
          await page.getByTestId('plan-interest').waitFor()
          assert.equal(await page.getByTestId('plan-interest').getAttribute('data-state'), 'open')
          releaseUsage()
          // with billing available, an account-cap refusal's step is support (lib/scan/start-refusal.ts), not Settings
          const support = page.getByRole('link', { name: 'Contact support', exact: true })
          await support.waitFor()
          assert.equal(await support.getAttribute('href'), '/contact')
          assert.equal(await page.getByTestId('plan-interest').count(), 0)
          assert.doesNotMatch(await page.getByTestId('welcome-error').innerText(), /leave your email/i)
        } else {
          const link = page.getByRole('link', { name: width === 360 ? 'Check Leads' : 'See the running search', exact: true })
          assert.equal(await link.getAttribute('href'), '/app/leads')
        }
        assert.equal(await next.count(), 0, 'no immediate duplicate submission after an ambiguous, active or exhausted search')
        assert.deepEqual(posts.map(p => p.route), ['/api/scan/icp-from-url', '/api/settings/profile', '/api/scan'])
        continue
      }
      if (width === 390) await next.evaluate(button => { button.click(); button.click() })
      else await next.click()
      await page.waitForURL('**/app/leads?job_id='+job)
      const [save,scan] = posts.slice(-2)
      assert.equal(save.route, '/api/settings/profile'); assert.equal(scan.route, '/api/scan')
      assert.equal(posts.filter(p => p.route==='/api/scan').length,1)
      assert.equal(save.data.website, isSite ? 'https://studio.example/' : '', 'replace a stale website with no website for a description')
      assert.deepEqual(scan.data.icp, save.data.buyer, 'launch must include the same reviewed constraints that were saved')
      assert.equal(scan.data.reviewed, true, 'the confirmed first search is not an unrelated saved profile')
      if (width === 375) {
        assert.equal(scan.data.icp.summary,'Bookstores in Porto')
        assert.deepEqual(scan.data.icp.signals ?? [],[])
        assert.deepEqual(scan.data.icp.exclude,profile.exclude)
        assert.deepEqual(scan.data.icp.who ?? [],[])
        assert.equal(scan.data.query,'Bookstores in Porto')
        continue
      }
      if (width !== 320) {
        assert.deepEqual(scan.data.icp.signals, profile.signals)
        assert.deepEqual(scan.data.icp.exclude, profile.exclude)
      } else assert.deepEqual(scan.data.icp, { summary: 'Tour companies in Porto' })
      assert.equal(scan.data.offer, isSite ? siteOffer : value)
      const audience = isSite
        ? 'Businesses seeking new customers, Sales and business development teams and Agencies and service businesses seeking company leads'
        : local ? 'Independent retailers, Toronto' : 'Publishers'
      assert.equal(scan.data.query, width === 320 ? 'Tour companies in Porto' : audience, 'only the positive audience can set the location and role')
      if (width === 320) assert.ok(!JSON.stringify(save.data.buyer).includes('Publishers'))
      else assert.deepEqual(save.data.buyer.who,profile.who)
    } catch (e) { failures.push([width, e.stack.split('\n').filter(line => line.includes('welcome-audience.ui.mjs') || !line.trim().startsWith('at ')).join('\n').slice(0,380)]) } finally { releaseUsage(); await ctx.close() }
  }
  assert.deepEqual(failures, [])
  console.log('Welcome audience UI passed: seller text, website, unlocated, corrections, invalid profile and save refusal')
} finally { await browser?.close(); server.stop() }
