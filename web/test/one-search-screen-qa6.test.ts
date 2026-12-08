// GetFoolish/dazl-qa#6 (owner decision 2026-12-08): the home page's form is the only place a search is typed. Signing
// in lands on it with the offer the person wrote there; the app's own two search forms are gone; /app/leads shows
// results. These pin the landing addresses and scan the app for anything that still points at a removed form.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { SEARCH_FORM_HREF, NEW_SEARCH_LABEL } from '../lib/search-entry.ts'
import { afterSignIn } from '../lib/invite-return.ts'
import { journey } from '../lib/journey.ts'

const root = join(import.meta.dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(root, dir))) {
    const p = `${dir}/${name}`
    if (statSync(join(root, p)).isDirectory()) files(p, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(p)
  }
  return out
}

test('the search form address is the home page with its form open', () => {
  // dazl-next workspace_page.py: the form sits in #app, shown only when the address ends in #app, and a kept offer
  // (localStorage dazl.draft-offer.v1) is put back into it on load
  assert.equal(SEARCH_FORM_HREF, '/#app')
  assert.equal(NEW_SEARCH_LABEL, 'New search')
})

test('a password sign-in or sign-up lands on the home page form; an invitation or a preview claim still wins', () => {
  const store = new Map<string, string>()
  const old = { sessionStorage: globalThis.sessionStorage }
  Object.assign(globalThis, { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } })
  try {
    assert.equal(afterSignIn(), '/#app')
    for (const v of ['https://evil.test', '/app', '//evil.test', null, 1]) assert.equal(afterSignIn(v), '/#app')
    store.set('dazl_invite', 'a'.repeat(64))
    assert.equal(afterSignIn(), `/app/join#t=${'a'.repeat(64)}`)
    assert.equal(afterSignIn('preview'), '/preview/claim')
  } finally { Object.assign(globalThis, old) }
  for (const route of ['app/api/auth/signin/route.ts', 'app/api/auth/signup/route.ts']) {
    assert.match(read(route), /redirect: SEARCH_FORM_HREF/, route)
    assert.doesNotMatch(read(route), /redirect: '\/app'/, route)
  }
  // the form posted without its script: the same landing, as a relative Location
  // (lib/signup-form-fallback.ts imports next/server, which plain node cannot resolve without a route loader: the
  // call itself is made in test/helpers/signup-form-1116-runtime.mts; here, the rule it runs)
  assert.match(read('lib/signup-form-fallback.ts'), /const to = code === 'signed_in' \? SEARCH_FORM_HREF : code === 'signed_in_claim' \? '\/preview\/claim' : /)
})

test('the sign-in and sign-up forms load the home page (another app on this origin), never a client-side route change', () => {
  const form = read('app/sign-up/sign-up-form.tsx')
  assert.doesNotMatch(form, /router\.push\(afterSignIn/)
  assert.equal(form.match(/leaveFor\(afterSignIn\(data\.resume\)\)/g)?.length, 2)
  assert.match(form, /window\.location\.assign\(to\)/)
})

test('Google sign-in and a Google link with no return page land on the home page form; an explicit return page is kept', () => {
  const cb = read('app/api/auth/callback/google/route.ts')
  assert.match(cb, /let landing = ret === 'settings' \? '\/app\/settings' : SEARCH_FORM_HREF/)
  assert.match(cb, /isClaimToken\(claimToken\) \? '\/preview\/claim' : SEARCH_FORM_HREF/)
  assert.match(cb, /const next = safeNext\(req\.cookies\.get\(LINK_NEXT_COOKIE\)\?\.value\)/)
  assert.doesNotMatch(cb, /next \?\? '\/app\/settings#account'/)
  // Settings asks to come back to Settings itself
  assert.match(read('app/app/settings/account-panel.tsx'), /href=\{linkGoogleHref\('\/app\/settings'\)\}/)
})

test('/app has no search form of its own: one New search link to the home page form', () => {
  assert.equal(existsSync(join(root, 'app/app/first-run.tsx')), false)
  const page = read('app/app/page.tsx')
  assert.doesNotMatch(page, /FirstRun|first-run/)
  assert.equal(page.match(/<NewSearchLink\b/g)?.length, 1)
  const link = read('app/app/new-search-link.tsx')
  // a plain link: the home page is not a route of this app, so it must load
  assert.match(link, /<a href=\{SEARCH_FORM_HREF\}/)
  assert.match(link, /NEW_SEARCH_LABEL/)
})

test('/app/leads shows results and offers the same link where it had a form', () => {
  const leads = read('app/app/leads/leads-client.tsx')
  assert.match(leads, /<NewSearchLink\b/)
  for (const gone of ['Who do you want to reach?', 'Find people who...', 'Review profile first', "'/api/scan'", '/api/scan/icp', 'EstimateConfirm', 'play-suggestion'])
    assert.equal(leads.includes(gone), false, gone)
  assert.doesNotMatch(leads, /<textarea id="play"/)
})

test('Home tells a new account to use New search, and the business profile is edited on Your business', () => {
  const none = journey({ profile: { sells: '', website: '' }, jobs: [], leads: null, drafts: null })
  assert.equal(none.stage, 'no_play')
  assert.equal(none.action, null)
  assert.match(none.line, /New search/)
  const job = { id: 'a'.repeat(24), status: 'done', query: 'bakeries opening a second shop', csv_domain: null, test_only: false, created_at: 1, lead_count: 0, error: null }
  const some = journey({ profile: { sells: '', website: '' }, jobs: [job as never], leads: null, drafts: null })
  assert.equal(some.stage, 'no_profile')
  assert.equal(some.action?.href, '/app/business')
})

test('nothing in the app links to a removed search form', () => {
  const offenders: string[] = []
  for (const f of [...files('app'), ...files('lib')]) {
    const src = read(f)
    // the first-run steps on Home (?setup=site, ?setup=brain) and the Leads page's prefilled search box (?q=, ?fresh=1)
    if (/[?&]setup=/.test(src)) offenders.push(`${f}: ?setup=`)
    if (/\/app\/leads\?q=|\/app\/leads\?\$\{|[?&]fresh=1/.test(src)) offenders.push(`${f}: /app/leads?q=`)
    if (/from ['"][^'"]*first-run['"]/.test(src)) offenders.push(`${f}: imports first-run`)
    if (/from ['"][^'"]*kept-offer['"]/.test(src)) offenders.push(`${f}: imports kept-offer`)
    // a link whose words promise a search form on a page that no longer has one
    for (const m of src.matchAll(/href=["'{]+\/app(?:\/leads)?["'}]+[^>]*>([^<]{0,80})</g))
      if (/\b(run your first|start a play|new play|find leads|start a search|new search)\b/i.test(m[1])) offenders.push(`${f}: "${m[1].trim()}" links to an app page`)
  }
  assert.deepEqual(offenders, [])
})

test('the routes the home page starts and follows a search with are still there', () => {
  // dazl-next posts to /api/scan and reads /api/scan/status, /api/scan/cancel and /api/leads
  for (const r of ['app/api/scan/route.ts', 'app/api/scan/status/route.ts', 'app/api/scan/cancel/route.ts', 'app/api/leads/route.ts'])
    assert.equal(existsSync(join(root, r)), true, r)
})
