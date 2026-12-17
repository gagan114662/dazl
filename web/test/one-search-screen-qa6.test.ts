// GetFoolish/dazl-qa#6 (owner decision 2026-12-08): the home page's form is the only place a search is typed. Signing
// in lands on it with the offer the person wrote there; the app's own two search forms are gone; /app/leads shows
// results. These pin the landing addresses and scan the app for anything that still points at a removed form.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { SEARCH_FORM_HREF, NEW_SEARCH_LABEL, APP_SEARCH_HREF, homeFormPresent, isLanding, searchFormHref, signInLanding } from '../lib/search-entry.ts'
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
  assert.equal(SEARCH_FORM_HREF, '/app#new-search')
  assert.equal(NEW_SEARCH_LABEL, 'New search')
})

test('the home page site being in front of the app is a setting, never a hostname guess', () => {
  assert.equal(homeFormPresent({ HOME_SEARCH_FORM: 'on' }), true)
  for (const env of [{}, { HOME_SEARCH_FORM: '' }, { HOME_SEARCH_FORM: '1' }, { PUBLIC_BASE_URL: 'https://dazl.ai' }]) assert.equal(homeFormPresent(env), false)
  assert.equal(searchFormHref(true), '/app#new-search')
  // without it the app keeps one search box, on Leads
  assert.equal(searchFormHref(false), APP_SEARCH_HREF)
  assert.equal(APP_SEARCH_HREF, '/app#new-search')
})

test('where sign-in lands: the form for a customer from the home page or with no search yet, the app for one with searches', () => {
  assert.equal(signInLanding({ homeForm: true, fromHome: false, hasSearches: false }), '/app')
  assert.equal(signInLanding({ homeForm: true, fromHome: true, hasSearches: true }), '/app')
  // a returning customer's sign-in does not depend on the home page site being up
  assert.equal(signInLanding({ homeForm: true, fromHome: false, hasSearches: true }), '/app')
  // staging, previews, a local run: there is no such form, whatever the marker says
  for (const fromHome of [true, false]) for (const hasSearches of [true, false]) assert.equal(signInLanding({ homeForm: false, fromHome, hasSearches }), '/app')
  for (const v of ['/app', '/app#new-search']) assert.equal(isLanding(v), true)
  for (const v of ['https://evil.test', '//evil.test', '/app/settings', '/#app?x', '', null, 1]) assert.equal(isLanding(v), false)
})

test('the sign-in forms take only the two fixed landings from the answer; an invitation or a preview claim still wins', () => {
  const store = new Map<string, string>()
  const old = { sessionStorage: globalThis.sessionStorage }
  Object.assign(globalThis, { sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) } })
  try {
    assert.equal(afterSignIn(undefined, '/app#new-search'), '/app#new-search')
    assert.equal(afterSignIn(undefined, '/app'), '/app')
    for (const v of ['https://evil.test', '//evil.test', '/app/settings', undefined, null, 1]) assert.equal(afterSignIn(undefined, v), '/app')
    store.set('dazl_invite', 'a'.repeat(64))
    assert.equal(afterSignIn(undefined, '/app#new-search'), `/app/join#t=${'a'.repeat(64)}`)
    assert.equal(afterSignIn('preview', '/app#new-search'), '/preview/claim')
    // the from=home marker is this tab's and is used once
    store.set('dazl_from', 'home'); afterSignIn(); assert.equal(store.has('dazl_from'), false)
  } finally { Object.assign(globalThis, old) }
  assert.match(read('app/api/auth/signin/route.ts'), /redirect: await landingAfterSignIn\(await getDb\(\), token, body\?\.from === 'home'\)/)
  assert.match(read('app/api/auth/signup/route.ts'), /redirect: signInLanding\(\{ homeForm: homeFormPresent\(\), fromHome: false, hasSearches: false \}\)/)
  assert.match(read('lib/signup-form-fallback.ts'), /code === 'signed_in' \? signInLanding\(/)
  const form = read('app/sign-up/sign-up-form.tsx')
  // the home page is another site on this origin: a page load, never a client-side route change
  assert.doesNotMatch(form, /router\.push\(afterSignIn/)
  assert.equal(form.match(/leaveFor\(afterSignIn\(data\.resume, data\.redirect\)\)/g)?.length, 2)
  assert.match(form, /window\.location\.assign\(to\)/)
  assert.match(form, /fromHome\(\) \? \{ from: 'home' \} : \{\}/)
})

test('Google sign-in follows the same rule; a Google link returns to its page, or to the home page form when it named none', () => {
  const cb = read('app/api/auth/callback/google/route.ts')
  assert.match(cb, /const home = await landingAfterSignIn\(db, session, req\.cookies\.get\(FROM_COOKIE\)\?\.value === 'home'\)/)
  assert.match(cb, /let landing: string = ret === 'settings' \? '\/app\/settings' : home/)
  assert.match(cb, /const next = safeNext\(req\.cookies\.get\(LINK_NEXT_COOKIE\)\?\.value\)/)
  assert.match(cb, /const home = !next && homeFormPresent\(\)/)
  assert.match(read('app/api/auth/google/route.ts'), /searchParams\.get\('from'\) === 'home'\) setFromCookie/)
  // Settings asks to come back to Settings itself
  assert.match(read('app/app/settings/account-panel.tsx'), /href=\{linkGoogleHref\('\/app\/settings'\)\}/)
  const landing = read('lib/sign-in-landing.ts')
  assert.match(landing, /SELECT 1 AS n FROM scan_jobs WHERE user_id = \? LIMIT 1/)
  assert.match(landing, /catch \{ return '\/app' \}/)
})

test('/app owns the signed-in composer: one field, no second New search button', () => {
  assert.equal(existsSync(join(root, 'app/app/first-run.tsx')), false)
  const page = read('app/app/page.tsx')
  assert.doesNotMatch(page, /FirstRun|first-run/)
  assert.equal(page.includes('NewSearchLink'), false, 'Home has the field itself, not a link to it')
  assert.match(page, /<HomeSearch\s*\/>/)
  const link = read('app/app/new-search-link.tsx')
  // a plain link to the form that exists here: the home page is not a route of this app, so it must load
  assert.match(link, /<a href=\{useSearchFormHref\(\)\}/)
  assert.match(link, /NEW_SEARCH_LABEL/)
  assert.match(read('app/app/layout.tsx'), /<SearchEntryProvider homeForm=\{homeFormPresent\(\)\}>/)
})

test('/app/leads shows results; where it had a form it has the link, and its own box only where there is no home page form', () => {
  const leads = read('app/app/leads/leads-client.tsx')
  assert.match(leads, /\{homeForm\s*\? <NewSearchLink \/>\s*: <AppSearchStart [^\n]*\/>\}/)
  assert.equal(leads.includes('Searches start on'), false)
  for (const gone of ['Describe who you want to reach', 'Find people who...', 'Review profile first', "'/api/scan'", '/api/scan/icp', 'EstimateConfirm', 'play-suggestion'])
    assert.equal(leads.includes(gone), false, gone)
  assert.doesNotMatch(leads, /<textarea id="play"/)
  // the box sends the saved offer with the sentence (a sentence alone is refused by POST /api/scan for an account with no
  // saved offer); what you sell is not asked on Home, and an account with none saved is pointed at Settings instead of searched
  const box = read('app/app/leads/app-search-start.tsx')
  assert.match(box, /fetch\('\/api\/scan', \{ method: 'POST'[^\n]*body: JSON\.stringify\(\{ offer, query: query\.trim\(\) \}\)/)
  assert.equal(box.includes('app-search-offer'), false)
  assert.match(box, /if \(submitting\.current \|\| reviewNeeded \|\| !profileReady \|\| needsOffer\) return/)
  assert.match(box, /data-testid="needs-offer"[^\n]*href={WELCOME_HREF}/)
  assert.match(box, /<label htmlFor="app-search-query">Who do you want to <span>reach\?<\/span><\/label>/)
  assert.match(box, /<textarea id="app-search-query"[^>]*\brequired\b/)
  // "Change the search" reaches the form in one click, through the link that knows which form exists here
  assert.equal(journeyChange(), SEARCH_FORM_HREF)
  assert.match(read('app/app/ui/go-link.tsx'), /href === SEARCH_FORM_HREF\s*\? <a href=\{form\}/)
})

function journeyChange(): string | undefined {
  const job = { id: 'b'.repeat(24), status: 'done', query: 'bakeries opening a second shop', csv_domain: null, test_only: false, created_at: 1, lead_count: 1, error: null }
  const lead = { id: 'l1', company: 'A', review_reason: 'undated', needs_review: 1 }
  const j = journey({ profile: { sells: 'x', website: '' }, jobs: [job as never], leads: [lead as never], drafts: null })
  return j.stage === 'research_only' ? j.action?.href : read('lib/journey.ts').match(/label: 'Change the search', href: (SEARCH_FORM_HREF)/) ? SEARCH_FORM_HREF : undefined
}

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
