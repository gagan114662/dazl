// Rendered check, fully stubbed (no server, db, network or key). Run: cd web && NODE_PATH=<dir with esbuild and playwright> node test/ui/nav-more-1834.ui.mjs
// #1834 (PR #1878): an open part of the phone menu must not stay open after the person navigates (the first version kept
// the More section open forever). The sidebar is now four places and nothing else (94bc2f43, owner decision 2026-12-12:
// "No group headings, no More"; its static test nav-more-button-1834.test.ts was removed there), so what this checks is
// the same promise on the menu that remains: there is no More toggle or collapsible group left that could latch open, the
// four places render in order with aria-current following the route, and an open phone menu (the layout's CSS-only
// checkbox, app/app/nav-toggle.ts) closes when the route changes (#674). Real Nav in Chromium; next/navigation is stubbed
// to a path the harness drives, so a "navigation" re-renders the same Nav instance with a new route, as the app layout
// does. NOT RUN (exit 0) without esbuild/playwright; the browser job greps for NOT RUN, so there it must really run.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'
const require = createRequire(import.meta.url)
let esbuild, chromium
try { esbuild = require('esbuild'); ({ chromium } = require('playwright')) } catch (e) { console.log(`NOT RUN: ${e.message.split('\n')[0]}`); process.exit(0) }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const stub = `
  export const usePathname = () => globalThis.__PATH__ ?? '/app'
  export const useSearchParams = () => new URLSearchParams(globalThis.__SEARCH__ ?? '')
  export const useRouter = () => null
  export const useSelectedLayoutSegment = () => null
  export const useSelectedLayoutSegments = () => []
  export const notFound = () => { throw new Error('notFound') }
  export const redirect = () => { throw new Error('redirect') }
`
const bundle = await esbuild.build({
  stdin: { contents: `
    import React, { useState } from 'react'
    import { createRoot } from 'react-dom/client'
    import Nav from '@/app/app/nav'
    function Harness() {
      const [path, setPath] = useState('/app/settings')
      globalThis.__PATH__ = path
      return <div>
        <input id="navtoggle" type="checkbox" aria-label="Menu" />
        <Nav />
        <button data-testid="go-home" onClick={() => setPath('/app')}>home</button>
        <button data-testid="go-leads" onClick={() => setPath('/app/leads')}>leads</button>
      </div>
    }
    createRoot(document.getElementById('root')).render(<Harness />)
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', logLevel: 'error', alias: { '@': root },
  // process.env as a whole object: next/link pulls in Next's client runtime, which reads process.env.__NEXT_*
  // values the two single-key defines miss, and a bare `process` reference throws in the browser.
  define: { 'process.env': '{"NODE_ENV":"development","NEXT_PUBLIC_DAZL_STAGING":""}', 'process.env.NODE_ENV': '"development"', 'process.env.NEXT_PUBLIC_DAZL_STAGING': '""' },
  plugins: [{ name: 'next-navigation-stub', setup(b) {
    b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'next-navigation', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: stub, loader: 'js' }))
  } }],
})
const js = bundle.outputFiles[0].text
const browser = await chromium.launch(); const page = await browser.newPage()
const pageErrors = []
page.on('pageerror', e => pageErrors.push(e.message))
await page.route('**/*', async route => {
  const u = new URL(route.request().url())
  if (route.request().resourceType() === 'document') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>' })
  if (u.pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript', body: js })
  return route.fulfill({ status: 204, body: '' })
})
await page.goto('http://dazl.test/app/settings')
const nav = page.getByRole('navigation', { name: 'Main' })
await nav.getByRole('link').first().waitFor({ timeout: 10000 })
assert.deepEqual(pageErrors, [], 'the bundle runs without page errors')
// Nothing left that can latch open: no More toggle, no collapsible group in the menu.
assert.equal(await page.getByRole('button', { name: 'More' }).count(), 0, 'no More toggle (94bc2f43: four places, no More)')
assert.equal(await nav.locator('details, summary, [aria-expanded]').count(), 0, 'no collapsible group inside the menu')
assert.deepEqual((await nav.getByRole('link').allInnerTexts()).map(t => t.trim()), ['Search', 'Leads', 'Inbox', 'Settings'])
const current = async () => (await nav.locator('a[aria-current="page"]').allInnerTexts()).map(t => t.trim())
assert.deepEqual(await current(), ['Settings'], 'the page you are on is marked, and only it')
const menu = page.locator('#navtoggle')
const menuOpen = () => menu.evaluate(el => el.checked)
// Open the phone menu on this page, then navigate: the menu closes and the new page is the marked one.
await menu.check()
assert.equal(await menuOpen(), true, 'the menu opens on the page you are on')
await page.waitForTimeout(120)
assert.equal(await menuOpen(), true, 'and stays open while you stay there')
await page.getByTestId('go-home').click()
await page.waitForFunction(() => document.getElementById('navtoggle')?.checked === false, null, { timeout: 2000 })
assert.deepEqual(await current(), ['Search'], 'after navigating, Search is marked')
// Again from another page: every route change closes it, not only the first.
await menu.check()
await page.getByTestId('go-leads').click()
await page.waitForFunction(() => document.getElementById('navtoggle')?.checked === false, null, { timeout: 2000 })
assert.deepEqual(await current(), ['Leads'])
assert.deepEqual(pageErrors, [], 'no page errors while navigating')
await browser.close()
console.log('nav-more-1834: no More toggle left to latch open; the four places mark the current route; an open phone menu closes on navigation')
