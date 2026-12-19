// #1672 production smoke check: the Content-Security-Policy a production build really sends, and that nothing it serves breaks it.
// NOT part of `npm test` (needs a build and a browser). Run:  cd web && npm run build && node test/smoke/csp.smoke.mjs
// (also the last step of `npm run test:smoke`). Isolation as in harness.mjs: throwaway database, fenced server.
//
// Signed-in /app pages (nonce policy from proxy.ts, lib/csp.ts), for every /app page:
// - the policy has a nonce, no 'unsafe-inline' in effect and no 'unsafe-eval' for scripts, and a new nonce per request;
// - EVERY inline script in the HTML as served carries that nonce or has its sha256 in the policy (the prerendered shell's
//   scripts); any other is printed with its hash and fails the check; the same for inline <style> elements (nonce only);
// - in Chromium the page raises no securitypolicyviolation, and a script injected into it does not run.
// Public pages (static policy from next.config.ts): still served prerendered, no inline <style> element, no violation in Chromium.
// Their scripts still run under 'unsafe-inline'; the check prints how many inline scripts each page has, which is what a
// hash policy for them would have to list.
// Fails with exit 1. Missing playwright/chromium or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes that exit 0).
import { appRoutes, loadPlaywright, newContext, startServer } from './harness.mjs'
import { allowsAnyInline, inlineScripts, parseCsp, refusedInlineScripts, scriptSources } from '../helpers/csp-audit.mjs'
const { chromium } = loadPlaywright()

// Public pages, each prerendered today (production answers them with x-nextjs-prerender: 1).
const PUBLIC = ['/', '/terms', '/pricing', '/sign-in']
const routes = appRoutes()
const srv = await startServer()
const { base, token } = srv
const failures = []
const fail = (where, what) => { console.log(`FAIL ${where}: ${what}`); failures.push(`${where}: ${what}`) }
const nonceOf = csp => (scriptSources(csp) ?? []).map(s => /^'nonce-(.+)'$/.exec(s)?.[1]).find(Boolean)
const bareStyles = (html, nonce) => [...html.matchAll(/<style\b([^>]*)>/gi)].filter(m => !nonce || !m[1].includes(`nonce="${nonce}"`)).length
const get = (path, signed) => fetch(base + path, { headers: signed ? { cookie: `dazl_session=${token}` } : {}, redirect: 'manual' })

let browser
try {
  // 1. the HTML and headers as served
  let audited = 0
  const nonces = new Set()
  for (const route of routes) {
    const r = await get(route, true)
    const html = await r.text()
    if (r.status >= 300 && r.status < 400) { console.log(`ok   ${route} -> ${r.status} ${r.headers.get('location')} (no document)`); continue }
    if (r.status !== 200) { fail(route, `HTTP ${r.status}`); continue }
    const csp = r.headers.get('content-security-policy') ?? ''
    const nonce = nonceOf(csp)
    const before = failures.length
    if (!nonce) fail(route, `no nonce in the policy: ${csp || '(no policy)'}`)
    if (allowsAnyInline(csp)) fail(route, "'unsafe-inline' is in effect for scripts")
    if ((scriptSources(csp) ?? []).includes("'unsafe-eval'")) fail(route, "'unsafe-eval' allowed")
    if (csp.includes(',')) fail(route, 'more than one policy was sent')
    if (nonce) { if (nonces.has(nonce)) fail(route, 'a nonce was used twice'); nonces.add(nonce) }
    const scripts = inlineScripts(html)
    if (nonce && !scripts.some(s => s.nonce === nonce)) fail(route, 'no inline script carries the request nonce (Next did not read it from the forwarded policy)')
    for (const s of refusedInlineScripts(html, csp)) fail(route, `inline script with no nonce and no hash in the policy: sha256-${s.sha256} ${JSON.stringify(s.text.slice(0, 100))}`)
    const styles = bareStyles(html, nonce)
    if (styles) fail(route, `${styles} inline <style> element(s) without the nonce`)
    audited++
    if (failures.length === before) console.log(`ok   ${route}: ${scripts.length} inline scripts, ${scripts.filter(s => s.nonce === nonce).length} by nonce, ${scripts.filter(s => !s.nonce).length} by hash`)
  }
  if (!audited) fail('/app', 'no /app page answered 200, nothing was checked')
  { const a = nonceOf((await get(routes[0], true)).headers.get('content-security-policy')), b = nonceOf((await get(routes[0], true)).headers.get('content-security-policy')); if (!a || a === b) fail(routes[0], 'two requests got the same nonce') }
  { const r = await get('/app/leads', false); if (r.status < 300 || r.status >= 400) fail('/app/leads signed out', `HTTP ${r.status}, expected the redirect to sign-in`) }

  for (const route of PUBLIC) {
    const r = await get(route, false)
    const html = await r.text()
    const csp = r.headers.get('content-security-policy') ?? ''
    const all = parseCsp(csp)
    const before = failures.length
    if (r.status !== 200) fail(route, `HTTP ${r.status}`)
    if (!(r.headers.get('x-nextjs-prerender') ?? '').includes('1')) fail(route, 'no longer served prerendered (x-nextjs-prerender missing)')
    if ((all.get('style-src-elem') ?? []).join(' ') !== "'self'") fail(route, `style-src-elem is not 'self': ${csp || '(no policy)'}`)
    if ((all.get('object-src') ?? []).join(' ') !== "'none'") fail(route, "object-src is not 'none'")
    if (nonceOf(csp)) fail(route, 'a nonce on a prerendered page')
    if (csp.includes(',')) fail(route, 'more than one policy was sent')
    const styles = bareStyles(html)
    if (styles) fail(route, `${styles} inline <style> element(s): refused by style-src-elem`)
    if (failures.length === before) console.log(`ok   ${route}: prerendered; ${inlineScripts(html).length} inline scripts still run under 'unsafe-inline'`)
  }

  // 2. a real browser: no violation on any page, and the /app policy is enforced
  browser = await chromium.launch()
  const watch = async ctx => ctx.addInitScript(() => {
    window.__cspViolations = []
    document.addEventListener('securitypolicyviolation', e => window.__cspViolations.push(`${e.effectiveDirective} blocked ${e.blockedURI || 'inline'}${e.sample ? ` (${e.sample.slice(0, 40)})` : ''}`))
  })
  const visit = async (ctx, route) => {
    const page = await ctx.newPage(); const errs = []
    page.on('console', m => { if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) errs.push(m.text().split('\n')[0]) })
    await page.goto(base + route, { waitUntil: 'networkidle' })
    await page.waitForTimeout(500)
    for (const v of await page.evaluate(() => window.__cspViolations ?? ['the violation listener is missing'])) errs.push(v)
    return { page, errs: [...new Set(errs)] }
  }
  const signedCtx = await newContext(browser, srv); await watch(signedCtx)
  let enforced = false
  for (const route of routes) {
    const { page, errs } = await visit(signedCtx, route)
    for (const e of errs) fail(`${route} (browser)`, e)
    if (!errs.length) console.log(`ok   ${route} (browser): no violation`)
    if (!enforced && new URL(page.url()).pathname.startsWith('/app')) {
      // positive control: an inline script added to the page must not run
      const ran = await page.evaluate(() => { const s = document.createElement('script'); s.textContent = 'window.__injected = 1'; document.head.appendChild(s); return window.__injected === 1 })
      const seen = await page.evaluate(() => window.__cspViolations.length)
      if (ran || !seen) fail(`${route} (browser)`, 'an injected inline script ran: the nonce policy is not enforced')
      else { enforced = true; console.log(`ok   ${route} (browser): an injected inline script was refused`) }
    }
    await page.close()
  }
  if (!enforced) fail('/app (browser)', 'the injected-script control never ran')
  const publicCtx = await browser.newContext()
  await publicCtx.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await watch(publicCtx)
  for (const route of PUBLIC) {
    const { page, errs } = await visit(publicCtx, route)
    for (const e of errs) fail(`${route} (browser)`, e)
    if (!errs.length) console.log(`ok   ${route} (browser): no violation`)
    await page.close()
  }
} finally {
  await browser?.close()
  srv.stop()
}
if (failures.length) { console.log(`\n${failures.length} Content-Security-Policy problem(s)`); process.exit(1) }
console.log(`\nContent-Security-Policy holds on ${routes.length} /app pages (nonce and shell hashes) and ${PUBLIC.length} public pages (static policy) of the production build.`)
