// Real browser, simulated API only. No account, model request, database or outreach.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const tools = createRequire(process.env.DAZL_UI_TOOLS + '/package.json')
const { build } = tools('esbuild')
const { chromium } = createRequire(process.env.DAZL_UI_BROWSER + '/package.json')('playwright-core')
const bundle = await build({ stdin: { contents: `import React from 'react'; import {createRoot} from 'react-dom/client'; import HomeSearch from '@/app/app/home-search'; import NewSearchLink from '@/app/app/new-search-link'; import {SearchEntryProvider} from '@/app/app/search-entry-context'; createRoot(document.getElementById('root')).render(<SearchEntryProvider homeForm={true}><NewSearchLink/><HomeSearch/></SearchEntryProvider>);`, resolveDir: root, loader: 'tsx' }, bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', alias: {'@': root}, define: {'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""'}, logLevel: 'error' })
let browser
const pending = []
const posts = []
const errors = []
try {
  browser = await chromium.launch({ executablePath: process.env.CHROME_EXECUTABLE, args: ['--no-sandbox'] })
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url())
    if (url.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text })
    if (url.pathname === '/api/settings/profile') return route.fulfill({contentType:'application/json',body:JSON.stringify({sells:req.method()==='POST'?req.postDataJSON().sells:'Commercial cleaning services'})})
    if (url.pathname === '/api/usage') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ plan: 'free', billing_available: false }) })
    if (url.pathname === '/api/scan') {
      assert.equal(req.method(), 'POST')
      posts.push(req.postDataJSON())
      await new Promise(resolve => pending.push(resolve))
      return route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'Too many scans. Try again later.' }) }).catch(() => {})
    }
    if (req.resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' })
    throw new Error('Unexpected fixture request: ' + url.pathname)
  })
  await page.goto('http://dazl.fixture.test/app')
  const form = page.getByTestId('app-search-start')
  await form.waitFor()
  await page.locator('#app-search-offer').fill('Commercial cleaning services')
  await page.locator('#app-search-query').fill('commercial cleaning Mississauga')
  assert.equal(await page.getByTestId('new-search').getAttribute('href'), '/app#new-search')
  await form.evaluate(f => { f.requestSubmit(); f.requestSubmit() })
  await page.waitForTimeout(300)
  assert.equal(posts.length, 1, 'two same-tick submissions must admit only one paid search')
  assert.deepEqual(posts[0], { offer: 'Commercial cleaning services', query: 'commercial cleaning Mississauga' })
  pending.splice(0).forEach(resolve => resolve())
  await page.getByTestId('search-refused').waitFor()
  assert.match(await page.getByTestId('search-refused').innerText(), /Too many searches/)
  assert.equal(await page.locator('#app-search-query').inputValue(), 'commercial cleaning Mississauga')
  assert.equal(await page.locator('form form').count(), 0)
  assert.deepEqual(errors, [])
  console.log('PASS: signed-in composer typeable; app-only entry; one POST for two submissions; quota refusal retains input; no nested form or browser exception. Simulated API, local browser.')
} finally {
  pending.splice(0).forEach(resolve => resolve())
  if (browser) await browser.close()
}
