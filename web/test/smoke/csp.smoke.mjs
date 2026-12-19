// #1672 production smoke check: the Content-Security-Policy a production build really sends, and that nothing it serves breaks it.
// NOT part of `npm test` (needs a build and a browser). Run:  cd web && npm run build && node test/smoke/csp.smoke.mjs
// (also the last step of `npm run test:smoke`). Isolation as in harness.mjs: throwaway database, fenced server.
//
// Signed-in /app pages. The enforced policy must be exactly the one they had before; the nonce policy (proxy.ts, lib/csp.ts) is
// sent as Content-Security-Policy-Report-Only. Checked for every /app page (the ones with an [id] too, with a made-up id) and
// for a page forced into the /app error boundary:
// - the report-only policy has a nonce, no 'unsafe-inline' in effect and no 'unsafe-eval' for scripts, a new nonce per request;
// - EVERY inline script in the HTML as served carries that nonce or has its sha256 in the policy (the prerendered shell's
//   scripts); any other is printed with its hash and fails the check; the same for inline <style> elements (nonce only);
// - in Chromium the page raises NO securitypolicyviolation, enforced or report-only, and the server receives no report;
// - control: a script injected into a page does raise a report-only violation, and the report reaches /api/csp-report, which
//   logs it. (So "no violation" above means the policy was watching.)
// /app/does-not-exist is no /app page: it is answered 404 with the prerendered not-found document, which has no nonce in it,
// so it must carry the enforced policy alone (no report-only policy) and raise no violation. For every document under /app the
// rule is the same: a nonce policy only on a document whose scripts carry that nonce.
// Public pages (static policy from next.config.ts, enforced), every public page under app/: no inline <style> element in the
// HTML or in the page after it has run, no violation in Chromium; the four known prerendered ones are still served prerendered.
// Their scripts still run under 'unsafe-inline'; the check prints how many inline scripts each has.
// Not covered: app/global-error.tsx. It replaces the document only when the root layout itself fails, which a production build
// cannot be made to do without a hook in production code. It writes no <script> and no <style> (test/csp-1672.test.ts).
// Fails with exit 1. Missing playwright/chromium or build: NOT RUN, exit 2 (SMOKE_ALLOW_SKIP=1 makes that exit 0).
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { appRoutes, loadPlaywright, newContext, root, startServer } from './harness.mjs'
import { allowsAnyInline, inlineScripts, parseCsp, refusedInlineScripts, scriptSources } from '../helpers/csp-audit.mjs'
const { chromium } = loadPlaywright()

const LEGACY = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
// Public pages known to be prerendered (production answers them with x-nextjs-prerender: 1).
const PRERENDERED = ['/', '/terms', '/pricing', '/sign-in']
// Every page under app/ outside /app and /api; dynamic segments are skipped.
function publicRoutes(dir = path.join(root, 'app'), route = '') {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name.startsWith('[') || name.startsWith('_') || (route === '' && (name === 'app' || name === 'api'))) continue
      out.push(...publicRoutes(full, name.startsWith('(') ? route : `${route}/${name}`))
    } else if (name === 'page.tsx') out.push(route || '/')
  }
  return out.sort()
}
const routes = appRoutes()
// The /app pages with a dynamic segment, each with a made-up id (the page renders for the request and says what it has to).
function dynamicAppRoutes(dir = path.join(root, 'app/app'), route = '/app', dynamic = false) {
  const out = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) { if (!name.startsWith('_')) out.push(...dynamicAppRoutes(full, `${route}/${name.startsWith('[') ? 'x1' : name}`, dynamic || name.startsWith('['))) }
    else if (name === 'page.tsx' && dynamic) out.push(route)
  }
  return out.sort()
}
const dynamicRoutes = dynamicAppRoutes()
const NOT_FOUND = '/app/does-not-exist'
const publics = [...new Set([...PRERENDERED, ...publicRoutes()])]
const srv = await startServer()
const { base, token } = srv
const failures = []
const fail = (where, what) => { console.log(`FAIL ${where}: ${what}`); failures.push(`${where}: ${what}`) }
const nonceOf = csp => (scriptSources(csp) ?? []).map(s => /^'nonce-(.+)'$/.exec(s)?.[1]).find(Boolean)
const bareStyles = (html, nonce) => [...html.matchAll(/<style\b([^>]*)>/gi)].filter(m => !nonce || !m[1].includes(`nonce="${nonce}"`)).length
const get = (route, signed) => fetch(base + route, { headers: signed ? { cookie: `dazl_session=${token}` } : {}, redirect: 'manual' })
const reportsLogged = () => (srv.log().match(/"type":"csp_report"/g) ?? []).length

let browser
try {
  // 1. the HTML and headers as served
  let audited = 0
  const nonces = new Set()
  for (const route of [...routes, ...dynamicRoutes, NOT_FOUND]) {
    const r = await get(route, true)
    const html = await r.text()
    if (r.status >= 300 && r.status < 400) { console.log(`ok   ${route} -> ${r.status} ${r.headers.get('location')} (no document)`); continue }
    // a page answers 200; a made-up id may also be answered 404 by the page itself; the unknown path is 404
    if (route === NOT_FOUND ? r.status !== 404 : r.status !== 200 && !(r.status === 404 && dynamicRoutes.includes(route))) { fail(route, `HTTP ${r.status}`); continue }
    const before = failures.length
    if (r.headers.get('content-security-policy') !== LEGACY) fail(route, `the enforced policy changed: ${r.headers.get('content-security-policy') ?? '(none)'}`)
    const csp = r.headers.get('content-security-policy-report-only') ?? ''
    if (route === NOT_FOUND) {
      // the prerendered not-found document: no nonce in it, so no nonce policy on it
      if (csp) fail(route, `a nonce policy on a document that is not a page route: ${csp}`)
      if (inlineScripts(html).some(s => s.nonce)) fail(route, 'this document was expected to be the prerendered one, but its scripts carry a nonce')
      if (failures.length === before) console.log(`ok   ${route}: HTTP 404, the prerendered not-found document under the enforced policy alone`)
      continue
    }
    const nonce = nonceOf(csp)
    if (!nonce) fail(route, `no nonce in the report-only policy: ${csp || '(no policy)'}`)
    if (allowsAnyInline(csp)) fail(route, "'unsafe-inline' is in effect for scripts")
    if ((scriptSources(csp) ?? []).includes("'unsafe-eval'")) fail(route, "'unsafe-eval' allowed")
    if ((parseCsp(csp).get('report-uri') ?? []).join(' ') !== '/api/csp-report') fail(route, 'no report-uri /api/csp-report')
    if (csp.includes(',')) fail(route, 'more than one report-only policy was sent')
    if (nonce) { if (nonces.has(nonce)) fail(route, 'a nonce was used twice'); nonces.add(nonce) }
    const scripts = inlineScripts(html)
    if (nonce && !scripts.some(s => s.nonce === nonce)) fail(route, 'no inline script carries the request nonce (Next did not read it from the forwarded policy)')
    for (const s of refusedInlineScripts(html, csp)) fail(route, `inline script with no nonce and no hash in the policy: sha256-${s.sha256} ${JSON.stringify(s.text.slice(0, 100))}`)
    const styles = bareStyles(html, nonce)
    if (styles) fail(route, `${styles} inline <style> element(s) without the nonce`)
    audited++
    if (failures.length === before) console.log(`ok   ${route}: HTTP ${r.status}, ${scripts.length} inline scripts, ${scripts.filter(s => s.nonce === nonce).length} by nonce, ${scripts.filter(s => !s.nonce).length} by hash`)
  }
  if (audited < 2) fail('/app', 'fewer than two /app documents answered, nothing was checked')
  { const a = nonceOf((await get(routes[0], true)).headers.get('content-security-policy-report-only')), b = nonceOf((await get(routes[0], true)).headers.get('content-security-policy-report-only')); if (!a || a === b) fail(routes[0], 'two requests got the same nonce') }
  { const r = await get('/app/leads', false); if (r.status < 300 || r.status >= 400) fail('/app/leads signed out', `HTTP ${r.status}, expected the redirect to sign-in`) }

  for (const route of publics) {
    const r = await get(route, false)
    const html = await r.text()
    if (r.status >= 300 && r.status < 400) { console.log(`ok   ${route} -> ${r.status} ${r.headers.get('location')} (no document)`); continue }
    const csp = r.headers.get('content-security-policy') ?? ''
    const all = parseCsp(csp)
    const before = failures.length
    if (PRERENDERED.includes(route)) {
      if (r.status !== 200) fail(route, `HTTP ${r.status}`)
      if (!(r.headers.get('x-nextjs-prerender') ?? '').includes('1')) fail(route, 'no longer served prerendered (x-nextjs-prerender missing)')
    }
    if ((all.get('style-src-elem') ?? []).join(' ') !== "'self'") fail(route, `style-src-elem is not 'self': ${csp || '(no policy)'}`)
    if ((all.get('object-src') ?? []).join(' ') !== "'none'") fail(route, "object-src is not 'none'")
    if (nonceOf(csp) || r.headers.get('content-security-policy-report-only')) fail(route, 'a nonce or a report-only policy on a public page')
    if (csp.includes(',')) fail(route, 'more than one policy was sent')
    const styles = bareStyles(html)
    if (styles) fail(route, `${styles} inline <style> element(s) in the HTML: refused by style-src-elem`)
    if (failures.length === before) console.log(`ok   ${route}: HTTP ${r.status}${PRERENDERED.includes(route) ? ', prerendered' : ''}, no inline <style>; ${inlineScripts(html).length} inline scripts still run under 'unsafe-inline'`)
  }

  // 2. a real browser: no violation of either policy on any page
  browser = await chromium.launch()
  const watch = ctx => ctx.addInitScript(() => {
    window.__cspViolations = []
    document.addEventListener('securitypolicyviolation', e => window.__cspViolations.push(`${e.disposition} ${e.effectiveDirective} blocked ${e.blockedURI || 'inline'}${e.sample ? ` (${e.sample.slice(0, 40)})` : ''}`))
  })
  const settle = async page => { await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(500) }
  const violations = async (page, errs = []) => [...new Set([...errs, ...await page.evaluate(() => window.__cspViolations ?? ['the violation listener is missing'])])]
  const open = async (ctx, route) => {
    const page = await ctx.newPage(); const errs = []
    page.on('console', m => { if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) errs.push(m.text().split('\n')[0]) })
    await page.goto(base + route, { waitUntil: 'networkidle' })
    await settle(page)
    return { page, errs }
  }
  const check = async (page, errs, where) => {
    const found = await violations(page, errs)
    for (const e of found) fail(`${where} (browser)`, e)
    if (!found.length) console.log(`ok   ${where} (browser): no violation`)
  }

  const signedCtx = await newContext(browser, srv); await watch(signedCtx)
  for (const route of [...routes, ...dynamicRoutes, NOT_FOUND]) {
    const { page, errs } = await open(signedCtx, route)
    await check(page, errs, route)
    await page.close()
  }

  // a page forced into the /app error boundary, the way test/ui/app-error.ui.mjs does it: after an approval the outreach list
  // comes back malformed, so the page throws while rendering
  {
    let approved = false
    const draft = { id: 'm1', to_email: 'owner@dentist.example', subject: 'Your new office', body: 'Hi Dr. Lee, congrats on the new office.', status: 'draft', error: null, sent_at: null, send_footer: 'Dana\n1 Main St\nUnsubscribe', evidence_state: 'machine', provenance: null }
    const ctx = await browser.newContext()
    await ctx.addCookies([{ name: 'dazl_session', value: token, url: base }])
    await watch(ctx)
    await ctx.route('**/*', route => {
      const u = new URL(route.request().url()); const p = u.pathname
      if (u.origin !== base) return route.abort()
      if (!p.startsWith('/api/') || p === '/api/csp-report' || p === '/api/client-errors') return route.continue()
      const json = body => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (p === '/api/outreach/m1' && route.request().method() === 'POST') { approved = true; return json({ ok: true }) }
      if (p === '/api/outreach') return json(approved ? { messages: { malformed: true } } : { messages: [draft] })
      if (p === '/api/outreach/sequences') return json({ sequences: [], test_addresses: [], status: {}, campaigns: [] })
      if (p === '/api/outreach/settings') return json({ gmail: { email: 'me@example.test', status: 'active', read_granted: false }, sender: { sender_name: 'Dana', postal_address: '1 Main St, Columbus OH' } })
      return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' })
    })
    const { page, errs } = await open(ctx, '/app/outreach')
    await page.getByRole('button', { name: 'Approve' }).click({ timeout: 10000 }).catch(() => {})
    const shown = await page.locator('main [role="alert"]').first().waitFor({ timeout: 10000 }).then(() => true, () => false)
    if (!shown) fail('/app/outreach forced error', 'the error boundary did not show, so the error page was not checked')
    await settle(page)
    await check(page, errs, '/app/outreach forced error')
    await ctx.close()
  }

  const publicCtx = await browser.newContext()
  await publicCtx.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await watch(publicCtx)
  for (const route of publics) {
    const { page, errs } = await open(publicCtx, route)
    const styles = await page.evaluate(() => document.querySelectorAll('style').length)
    if (styles) fail(`${route} (browser)`, `${styles} inline <style> element(s) in the page after it ran`)
    await check(page, errs, route)
    await page.close()
  }

  // 3. nothing above made a browser send a report; then the control: an injected script must be reported, end to end
  await new Promise(r => setTimeout(r, 1500))
  const before = reportsLogged()
  if (before) fail('/api/csp-report', `${before} report(s) reached the server from the pages above`)
  {
    const { page } = await open(signedCtx, '/app/leads')
    await page.evaluate(() => { window.__cspViolations.length = 0; const s = document.createElement('script'); s.textContent = 'window.__injected = 1'; document.head.appendChild(s) })
    await page.waitForTimeout(300)
    const seen = await page.evaluate(() => window.__cspViolations)
    if (!seen.some(v => v.startsWith('report script-src'))) fail('control', `an injected inline script raised no report-only violation: ${JSON.stringify(seen)}`)
    if (seen.some(v => v.startsWith('enforce'))) fail('control', `the enforced policy refused something: ${JSON.stringify(seen)}`)
    let logged = false
    for (let i = 0; i < 40 && !logged; i++) { logged = reportsLogged() > before; if (!logged) await new Promise(r => setTimeout(r, 250)) }
    if (!logged) fail('control', 'the report never reached /api/csp-report (no csp_report line in the server log)')
    else {
      const line = srv.log().split('\n').filter(l => l.includes('"type":"csp_report"')).at(-1)
      const want = '{"level":"warn","type":"csp_report","directive":"script-src-elem","blocked":"inline","path":"/app/leads","disposition":"report"}'
      if (line !== want) fail('control', `the logged report is ${line}, expected ${want}`)
      else console.log('ok   control: an injected inline script was reported, and /api/csp-report logged the directive, "inline" and the route template')
    }
    await page.close()
  }
} finally {
  await browser?.close()
  srv.stop()
}
if (failures.length) { console.log(`\n${failures.length} Content-Security-Policy problem(s)`); process.exit(1) }
console.log(`\nContent-Security-Policy holds on the production build: ${routes.length + dynamicRoutes.length} /app pages and a forced error page raise no report under the nonce policy (report-only), and the not-found document under /app carries the enforced policy alone; ${publics.length} public pages have no inline <style> and raise no violation.`)
