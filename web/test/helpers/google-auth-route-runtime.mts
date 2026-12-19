// Runs the REAL /api/auth/google and /api/auth/callback/google handlers against a temporary SQLite database, with
// Google's token and key endpoints answered by stubs (no network). Configuration is changed between requests on the
// same loaded modules, as runtime configuration added after a build would be.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { NextRequest } from 'next/server'

const SID = 'staging-signin-123.apps.googleusercontent.com', SSEC = 'GOCSPX-staging-only-secret'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }
const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const sign = (claims: Record<string, unknown>) => { const h = b({ alg: 'RS256', kid: 'k1', typ: 'JWT' }), c = b(claims); return `${h}.${c}.${createSign('RSA-SHA256').update(`${h}.${c}`).sign(privateKey).toString('base64url')}` }
// Google, stubbed: every call is recorded; the token endpoint answers with an ID token for the nonce under test
const calls: { url: string; body: string }[] = []
let nonce = '', idEmail = 'pat@example.test', idSub = 'g-1'
globalThis.fetch = (async (u: string | URL, init?: RequestInit) => {
  const url = String(u); calls.push({ url, body: String(init?.body ?? '') })
  if (url === 'https://www.googleapis.com/oauth2/v3/certs') return new Response(JSON.stringify({ keys: [jwk] }))
  if (url === 'https://oauth2.googleapis.com/token') {
    const aud = new URLSearchParams(String(init?.body)).get('client_id')
    return new Response(JSON.stringify({ id_token: sign({ iss: 'https://accounts.google.com', aud, exp: Math.floor(Date.now() / 1000) + 600, nonce, sub: idSub, email: idEmail, email_verified: true, name: 'Pat' }) }))
  }
  throw new Error(`Unexpected network call ${url}`)
}) as typeof fetch

process.env.DB_PATH = path.join(mkdtempSync(path.join(tmpdir(), 'dazl-gauth-')), 'app.db')
const KEYS = ['DAZL_ENV', 'PUBLIC_BASE_URL', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_SIGNIN_CLIENT_ID', 'GOOGLE_SIGNIN_CLIENT_SECRET']
const setEnv = (e: Record<string, string>) => { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, e) }
setEnv({}) // the "build": nothing configured when the modules load
const start = await import('../../app/api/auth/google/route.ts')
const callback = await import('../../app/api/auth/callback/google/route.ts')
const { getAuthDb } = await import('../../lib/db/sqlite-store.ts')
let ip = 0
const req = (url: string, cookie?: string) => new NextRequest(url, { headers: { 'x-forwarded-for': `10.0.0.${++ip}`, ...(cookie ? { cookie } : {}) } })
const STAGING = { DAZL_ENV: 'staging', PUBLIC_BASE_URL: 'https://staging.dazl.ai', GOOGLE_SIGNIN_CLIENT_ID: SID, GOOGLE_SIGNIN_CLIENT_SECRET: SSEC }
// #1319: the Google link result for the page (dazl_google_link, /app only, short-lived), '' when none was set
const linkResult = (r: Response) => /^dazl_google_link=([a-z_]+);.*Path=\/app/i.exec(r.headers.getSetCookie().find(c => c.startsWith('dazl_google_link=')) ?? '')?.[1] ?? ''
// GetFoolish/dazl-qa#6: where the home page site is in front of the app (HOME_SEARCH_FORM=on), a link with no return
// page goes back to the home page form (/#app), so its result cookie is readable there (Path=/ exactly, not /app); ''
// when none was set or it is scoped to /app
const linkResultHome = (r: Response) => /^dazl_google_link=([a-z_]+);.*Path=\/(?:;|$)/i.exec(r.headers.getSetCookie().find(c => c.startsWith('dazl_google_link=')) ?? '')?.[1] ?? ''
const noStore = (r: Response) => assert.match(r.headers.get('cache-control') ?? '', /no-store/, 'never cached')
const unavailable = (r: Response) => { assert.equal(r.status, 307); assert.match(r.headers.get('location')!, /\/sign-in\?error=google_unavailable$/); noStore(r) }

test('both routes are dynamic: configuration missing at load, then added, is used on the next request', async () => {
  // each handler opts out of prerendering before it reads configuration (the production build is checked by
  // test/ui/google-auth-runtime-config.ui.mjs)
  for (const f of ['app/api/auth/google/route.ts', 'app/api/auth/callback/google/route.ts']) assert.match(readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8'), /GET\(req: NextRequest\) \{\n(?:\s*\/\/.*\n)*\s*await connection\(\)\n\s*const cfg = signInConfig\(\)/)
  unavailable(await start.GET(req('https://staging.dazl.ai/api/auth/google')))
  unavailable(await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?code=c&state=s')))
  setEnv(STAGING)
  const r = await start.GET(req('https://staging.dazl.ai/api/auth/google'))
  assert.equal(r.status, 307); noStore(r)
  const to = new URL(r.headers.get('location')!)
  assert.equal(to.origin + to.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(to.searchParams.get('client_id'), SID)
  assert.equal(to.searchParams.get('redirect_uri'), 'https://staging.dazl.ai/api/auth/callback/google')
  assert.equal(to.searchParams.get('scope'), 'openid email profile', 'identity only: no Gmail scope')
  const set = r.headers.get('set-cookie')!
  for (const a of [/^dazl_oauth=[\w-]+\.[\w-]+\.[\w-]+;/, /Path=\/api\/auth/, /Domain=\.?staging\.dazl\.ai/i, /Secure/, /HttpOnly/, /SameSite=lax/i, /Max-Age=600/]) assert.match(set, a)
  // and removed again: unavailable again, nothing frozen either way
  setEnv({})
  unavailable(await start.GET(req('https://staging.dazl.ai/api/auth/google')))
  assert.equal(calls.length, 0)
})

test('staging: only the dedicated sign-in client at the staging address; any Gmail client credential disables sign-in', async () => {
  const cases: Record<string, string>[] = [
    { ...STAGING, GOOGLE_CLIENT_SECRET: 'GOCSPX-gmail' },                                     // the Gmail client present
    { ...STAGING, GOOGLE_CLIENT_ID: 'gmail.apps.googleusercontent.com' },
    { DAZL_ENV: 'staging', PUBLIC_BASE_URL: 'https://staging.dazl.ai', GOOGLE_CLIENT_ID: SID, GOOGLE_CLIENT_SECRET: SSEC }, // no dedicated client
    { ...STAGING, PUBLIC_BASE_URL: 'https://dazl.ai' },                                       // production's address
    { ...STAGING, PUBLIC_BASE_URL: 'http://staging.dazl.ai' },                                // not https
    { ...STAGING, GOOGLE_SIGNIN_CLIENT_SECRET: '' },
  ]
  for (const e of cases) { setEnv(e); unavailable(await start.GET(req('https://staging.dazl.ai/api/auth/google'))); unavailable(await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?code=c&state=s'))) }
  // production keeps signing in with its existing client when no dedicated one is set
  setEnv({ PUBLIC_BASE_URL: 'https://dazl.ai', GOOGLE_CLIENT_ID: 'prod.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'p' })
  const r = await start.GET(req('https://dazl.ai/api/auth/google'))
  assert.equal(new URL(r.headers.get('location')!).searchParams.get('client_id'), 'prod.apps.googleusercontent.com')
  assert.equal(calls.length, 0)
})

test('the callback URL and redirects come from PUBLIC_BASE_URL, never from the request\'s Host', async () => {
  setEnv(STAGING)
  const r = await start.GET(req('https://evil.example/api/auth/google'))
  assert.equal(new URL(r.headers.get('location')!).searchParams.get('redirect_uri'), 'https://staging.dazl.ai/api/auth/callback/google')
  assert.doesNotMatch(r.headers.get('set-cookie')!, /evil/)
  const bad = await callback.GET(req('https://evil.example/api/auth/callback/google?code=c&state=s'))
  assert.equal(bad.headers.get('location'), 'https://staging.dazl.ai/sign-in?error=google_failed'); noStore(bad)
})

test('staging callback: a full sign-in sets the session, clears the one-time cookie, and calls only the stubbed Google endpoints', async () => {
  setEnv(STAGING)
  const s = await start.GET(req('https://staging.dazl.ai/api/auth/google'))
  const cookie = /dazl_oauth=([^;]+)/.exec(s.headers.get('set-cookie')!)![1]
  const [state, n] = cookie.split('.'); nonce = n
  // a wrong state is refused and the one-time cookie cleared with the attributes it was set with
  const wrong = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=c&state=${'x'.repeat(32)}`, `dazl_oauth=${cookie}`))
  assert.equal(wrong.headers.get('location'), 'https://staging.dazl.ai/sign-in?error=google_failed'); noStore(wrong)
  for (const a of [/dazl_oauth=;/, /Max-Age=0/, /Path=\/api\/auth/, /Domain=\.?staging\.dazl\.ai/i, /Secure/, /HttpOnly/]) assert.match(wrong.headers.get('set-cookie')!, a)
  const r = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=the-code&state=${state}`, `dazl_oauth=${cookie}`))
  assert.equal(r.headers.get('location'), 'https://staging.dazl.ai/app'); noStore(r)
  const [session, cleared] = r.headers.getSetCookie()
  for (const a of [/^dazl_session=[0-9a-f]{64};/, /Path=\/;/, /Secure/, /HttpOnly/, /SameSite=lax/i]) assert.match(session, a)
  // #1686: the session cookie is host-only, like a password sign-in's, so the two replace one another; the one-time cookies above keep their Domain
  assert.doesNotMatch(session, /Domain=/i)
  assert.match(cleared, /^dazl_oauth=;.*Max-Age=0/)
  const token = new URLSearchParams(calls.find(c => c.url.endsWith('/token'))!.body)
  assert.equal(token.get('client_id'), SID); assert.equal(token.get('client_secret'), SSEC)
  assert.equal(token.get('redirect_uri'), 'https://staging.dazl.ai/api/auth/callback/google')
  assert.deepEqual([...new Set(calls.map(c => c.url))].sort(), ['https://oauth2.googleapis.com/token', 'https://www.googleapis.com/oauth2/v3/certs'])
  assert.equal((getAuthDb().prepare("SELECT count(*) n FROM users WHERE email = 'pat@example.test'").get() as { n: number }).n, 1)
  // Gmail stays stubbed in staging: signing in connected no Gmail account and nothing called Gmail
  assert.ok(!calls.some(c => c.url.includes('gmail')))
  console.log('GOOGLE_AUTH_ROUTES_OK')
})

test('re-authenticating with Google from Settings replaces this account\'s session and lands back on Settings', async () => {
  setEnv(STAGING)
  const s = await start.GET(req('https://staging.dazl.ai/api/auth/google?reauth=1'))
  const set = s.headers.getSetCookie()
  const cookie = /dazl_oauth=([^;]+)/.exec(set.join('\n'))![1]
  assert.ok(set.some(c => /^dazl_return=settings;.*Path=\/api\/auth/.test(c)))
  const [state, n] = cookie.split('.'); nonce = n
  const { createSession, getSessionUser } = await import('../../lib/auth-db.ts')
  const uid = (getAuthDb().prepare("SELECT id FROM users WHERE email = 'pat@example.test'").get() as { id: string }).id
  const old = await createSession(uid), other = await createSession('someone-else')
  const r = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=c2&state=${state}`, `dazl_oauth=${cookie}; dazl_return=settings; dazl_session=${old}`))
  assert.equal(r.headers.get('location'), 'https://staging.dazl.ai/app/settings')
  assert.ok(r.headers.getSetCookie().some(c => /^dazl_return=;.*Max-Age=0/.test(c)))
  assert.equal(await getSessionUser(old), null, 'the replaced session no longer works')
  // a cookie for another account is never touched by this sign-in
  const s2 = await start.GET(req('https://staging.dazl.ai/api/auth/google'))
  const c2 = /dazl_oauth=([^;]+)/.exec(s2.headers.get('set-cookie')!)![1]
  const [st2, n2] = c2.split('.'); nonce = n2
  const r2 = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=c3&state=${st2}`, `dazl_oauth=${c2}; dazl_session=${other}`))
  assert.equal(r2.headers.get('location'), 'https://staging.dazl.ai/app', 'no return cookie: the usual landing')
  assert.equal((getAuthDb().prepare('SELECT revoked_at FROM sessions WHERE user_id = ?').get('someone-else') as { revoked_at: number | null }).revoked_at, null)
  console.log('GOOGLE_REAUTH_OK')
})

test('linking Google from Settings: only the fresh, verified session of the account with that email; the session is kept', async () => {
  setEnv(STAGING)
  const { createPasswordUser, createSession } = await import('../../lib/auth-db.ts')
  await createPasswordUser({ id: 'L', email: 'link@example.test', name: 'L', business_name: 'L', password_hash: 'h', salt: 's' })
  getAuthDb().prepare("UPDATE users SET email_verified_at = 1 WHERE id = 'L'").run()
  idEmail = 'link@example.test'; idSub = 'g-link'
  // Settings' "Add Google sign-in" asks to come back to itself (next=/app/settings) and lands on its Account section;
  // a link with no return page lands there too (with the home page site in front it goes to that site's form: see the
  // HOME_SEARCH_FORM=on test below).
  const flow = async (session?: string, fromSettings = true) => {
    const s = await start.GET(req(`https://staging.dazl.ai/api/auth/google?link=1${fromSettings ? '&next=%2Fapp%2Fsettings' : ''}`))
    assert.ok(s.headers.getSetCookie().some(c => /^dazl_return=link;/.test(c)))
    if (fromSettings) assert.ok(s.headers.getSetCookie().some(c => /^dazl_link_next=%2Fapp%2Fsettings;/.test(c)), 'the Settings return page is kept for the callback')
    const c = /dazl_oauth=([^;]+)/.exec(s.headers.getSetCookie().join('\n'))![1]
    const [state, n] = c.split('.'); nonce = n
    const r = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=l&state=${state}`, `dazl_oauth=${c}; dazl_return=link${fromSettings ? '; dazl_link_next=%2Fapp%2Fsettings' : ''}${session ? `; dazl_session=${session}` : ''}`))
    assert.ok(!r.headers.getSetCookie().some(x => /^dazl_session=[0-9a-f]/.test(x)), 'linking never makes a new session')
    // #1319: the result rides in a short-lived cookie for the page, never in the address
    return `${r.headers.get('location')} ${linkResult(r)}`
  }
  const linked = () => getAuthDb().prepare("SELECT user_id FROM oauth_identities WHERE subject = 'g-link'").get()
  assert.equal(await flow(), 'https://staging.dazl.ai/app/settings#account signed_out')
  assert.equal(await flow(undefined, false), 'https://staging.dazl.ai/app/settings#account signed_out', 'no return page: Settings, with the result cookie scoped to the app')
  const stale = await createSession('L')
  getAuthDb().prepare('UPDATE sessions SET authed_at = ? WHERE user_id = ?').run(Math.floor(Date.now() / 1000) - 7200, 'L')
  assert.equal(await flow(stale), 'https://staging.dazl.ai/app/settings#account reauth_required')
  assert.equal(linked(), undefined)
  const fresh = await createSession('L')
  assert.equal(await flow(fresh), 'https://staging.dazl.ai/app/settings#account linked')
  assert.deepEqual(linked(), { user_id: 'L' })
  idEmail = 'pat@example.test'; idSub = 'g-1'
  console.log('GOOGLE_LINK_OK')
})

test('#1095 link=1&next: a dazl app page is kept for the callback; anything else, or none, clears it (no stale return page)', async () => {
  setEnv(STAGING)
  const cookie = (r: Response) => r.headers.getSetCookie().find(c => c.startsWith('dazl_link_next=')) ?? ''
  const kept = await start.GET(req('https://staging.dazl.ai/api/auth/google?link=1&next=%2Fapp%2Fleads%3Fjob_id%3Dabc'))
  assert.match(cookie(kept), /^dazl_link_next=%2Fapp%2Fleads%3Fjob_id%3Dabc;.*Path=\/api\/auth/i)
  assert.match(cookie(kept), /HttpOnly/i)
  for (const url of ['https://staging.dazl.ai/api/auth/google?link=1&next=https%3A%2F%2Fevil.example', 'https://staging.dazl.ai/api/auth/google?link=1&next=%2F%2Fevil.example', 'https://staging.dazl.ai/api/auth/google?link=1']) {
    const r = await start.GET(req(url))
    assert.match(cookie(r), /^dazl_link_next=;.*Max-Age=0/i, url)
  }
  // a plain sign-in (not a link) never sets it
  assert.equal(cookie(await start.GET(req('https://staging.dazl.ai/api/auth/google'))), '')
})

test('#1095 a failed or cancelled Google LINK clears link mode and its return page; any other return intent is kept (#416)', async () => {
  setEnv(STAGING)
  const set = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`)) ?? ''
  const failedLink = await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?error=access_denied', 'dazl_return=link; dazl_link_next=%2Fapp%2Fleads'))
  // back to the page that asked, never the sign-in page (whose Google button answers email_exists for this account)
  assert.equal(failedLink.headers.get('location'), 'https://staging.dazl.ai/app/leads'); assert.equal(linkResult(failedLink), 'failed')
  assert.match(set(failedLink, 'dazl_return'), /^dazl_return=;.*Max-Age=0/i, 'link mode cleared: the next plain sign-in signs in')
  assert.match(set(failedLink, 'dazl_link_next'), /^dazl_link_next=;.*Max-Age=0/i)
  // no (or an unsafe) return page: Settings, with the reason in the app-scoped cookie
  const noNext = await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?error=access_denied', 'dazl_return=link; dazl_link_next=https%3A%2F%2Fevil.example'))
  assert.equal(noNext.headers.get('location'), 'https://staging.dazl.ai/app/settings#account'); assert.equal(linkResult(noNext), 'failed'); assert.equal(linkResultHome(noNext), '', 'scoped to /app')
  const withQuery = await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?error=access_denied', 'dazl_return=link; dazl_link_next=%2Fapp%2Fleads%3Fjob_id%3Dabc'))
  assert.equal(withQuery.headers.get('location'), 'https://staging.dazl.ai/app/leads?job_id=abc'); assert.equal(linkResult(withQuery), 'failed')
  // a plain (non-link) failed sign-in still goes to the sign-in page
  const plain = await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?error=access_denied'))
  assert.match(plain.headers.get('location')!, /\/sign-in\?error=google_failed$/)
  const failedPreview = await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?error=access_denied', 'dazl_return=preview'))
  assert.equal(set(failedPreview, 'dazl_return'), '', 'a preview claim intent survives a failed round trip')
})

test('#1095 verify-and-link is safe: a cross-site link start is refused; a link that confirms the address signs out the other sessions and completes the queued sign-up conversion', async () => {
  setEnv(STAGING)
  // a cross-site page cannot start a link (it could drive a browser signed in to someone else's account)
  for (const site of ['cross-site', 'same-site']) {
    const r = await start.GET(new NextRequest('https://staging.dazl.ai/api/auth/google?link=1&next=%2Fapp%2Fleads', { headers: { 'x-forwarded-for': `10.1.0.${++ip}`, 'sec-fetch-site': site } }))
    assert.equal(r.headers.get('location'), 'https://staging.dazl.ai/app/settings#account', site); assert.equal(linkResult(r), 'failed', site)
    assert.ok(!r.headers.getSetCookie().some(c => /^dazl_(return|oauth|link_next)=[^;]/.test(c)), `${site}: no link state is set`)
  }
  for (const site of ['same-origin', 'none']) { // a dazl page, or typed into the address bar
    const ok = await start.GET(new NextRequest('https://staging.dazl.ai/api/auth/google?link=1', { headers: { 'x-forwarded-for': `10.1.0.${++ip}`, 'sec-fetch-site': site } }))
    assert.ok(ok.headers.getSetCookie().some(c => /^dazl_return=link;/.test(c)), `${site}: can start a link`)
  }
  // an unconfirmed password account with an older session elsewhere and a queued sign-up conversion
  const { createPasswordUser, createSession } = await import('../../lib/auth-db.ts')
  const { queuePendingLifecycleDb } = await import('../../lib/outreach/lifecycle.ts')
  const { getDb } = await import('../../lib/db/client.ts')
  await createPasswordUser({ id: 'VL', email: 'verify-link@example.test', name: 'V', business_name: 'V', password_hash: 'h', salt: 's' })
  await queuePendingLifecycleDb(await getDb(), 'signup', 'verify-link@example.test', 'VL')
  const elsewhere = await createSession('VL'); const here = await createSession('VL')
  idEmail = 'verify-link@example.test'; idSub = 'g-verify-link'
  const s = await start.GET(req('https://staging.dazl.ai/api/auth/google?link=1&next=%2Fapp%2Fleads'))
  const c = /dazl_oauth=([^;]+)/.exec(s.headers.getSetCookie().join('\n'))![1]
  const [state, n] = c.split('.'); nonce = n
  const r = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=v&state=${state}`, `dazl_oauth=${c}; dazl_return=link; dazl_link_next=%2Fapp%2Fleads; dazl_session=${here}`))
  assert.equal(r.headers.get('location'), 'https://staging.dazl.ai/app/leads'); assert.equal(linkResult(r), 'linked')
  const db = getAuthDb()
  assert.ok(Number((db.prepare("SELECT email_verified_at AS v FROM users WHERE id = 'VL'").get() as { v: number | null }).v) > 0, 'confirmed by the link')
  const { createHash } = await import('node:crypto')
  const h = (t: string) => createHash('sha256').update(t).digest('hex')
  const revoked = (t: string) => (db.prepare('SELECT revoked_at, revoke_reason FROM sessions WHERE id = ?').get(h(t)) as { revoked_at: number | null; revoke_reason: string | null })
  assert.equal(revoked(here).revoked_at, null, 'the session that proved the address is kept')
  assert.ok(revoked(elsewhere).revoked_at, 'every other session is signed out'); assert.equal(revoked(elsewhere).revoke_reason, 'google_link_verified')
  const ev = db.prepare("SELECT activated_at FROM lifecycle_events WHERE event_key = 'signup|verify-link@example.test'").get() as { activated_at: number | null }
  assert.ok(ev.activated_at, 'the queued sign-up conversion is completed (queued cold outreach to this address stops)')
  // an ALREADY confirmed account linking Google signs nobody out (only a link that confirms the address does)
  await createPasswordUser({ id: 'VC', email: 'confirmed-link@example.test', name: 'C', business_name: 'C', password_hash: 'h', salt: 's' })
  db.prepare("UPDATE users SET email_verified_at = 1 WHERE id = 'VC'").run()
  const other = await createSession('VC'); const mine = await createSession('VC')
  idEmail = 'confirmed-link@example.test'; idSub = 'g-confirmed-link'
  const s2 = await start.GET(req('https://staging.dazl.ai/api/auth/google?link=1'))
  const c2 = /dazl_oauth=([^;]+)/.exec(s2.headers.getSetCookie().join('\n'))![1]
  const [state2, n2] = c2.split('.'); nonce = n2
  const r2 = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=c2&state=${state2}`, `dazl_oauth=${c2}; dazl_return=link; dazl_session=${mine}`))
  assert.equal(r2.headers.get('location'), 'https://staging.dazl.ai/app/settings#account'); assert.equal(linkResult(r2), 'linked')
  assert.equal(revoked(other).revoked_at, null, 'a confirmed account keeps its other sessions')
})

// GetFoolish/dazl-qa#6: production sets HOME_SEARCH_FORM=on (the home page site, with the one search form, is in front
// of the app). Since 1b84be2f the landing no longer depends on where the visitor came from or whether the account has a
// search yet: signed-in search lives in the app.
test('HOME_SEARCH_FORM=on: Google sign-in lands on the app (its Home is the search box) for every account, the from=home marker is used once and never trusted; a link with no return page goes back to the search form', async () => {
  setEnv(STAGING)
  const { migrateScan } = await import('../../lib/scan/store.ts')
  const db = getAuthDb(); migrateScan(db)
  const signIn = async (email: string, sub: string, fromHome = false) => {
    idEmail = email; idSub = sub
    const s = await start.GET(req(`https://staging.dazl.ai/api/auth/google${fromHome ? '?from=home' : ''}`))
    const from = s.headers.getSetCookie().find(c => c.startsWith('dazl_from=')) ?? ''
    if (fromHome) for (const a of [/^dazl_from=home;/, /Max-Age=600/, /Path=\/api\/auth/, /HttpOnly/, /Secure/]) assert.match(from, a)
    else assert.equal(from, '', 'no marker unless the home page sent the visitor')
    const c = /dazl_oauth=([^;]+)/.exec(s.headers.getSetCookie().join('\n'))![1]
    const [state, n] = c.split('.'); nonce = n
    const r = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=h&state=${state}`, `dazl_oauth=${c}${fromHome ? '; dazl_from=home' : ''}`))
    assert.ok(r.headers.getSetCookie().some(x => /^dazl_session=[0-9a-f]{64};/.test(x)), 'signed in')
    assert.ok(r.headers.getSetCookie().some(x => /^dazl_from=;.*Max-Age=0/.test(x)), 'the marker is used once')
    noStore(r)
    return r.headers.get('location')
  }
  const tenantOf = (email: string) => (db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string }).id
  const search = (email: string) => db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location) VALUES (?, ?, 'x', 'x', 'x')").run(`job-${email}`, tenantOf(email))
  try {
    process.env.HOME_SEARCH_FORM = 'on'
    // 1b84be2f (signed-in search): signed-in customers always search inside the app, whose Home holds the search box
    // (lib/search-entry.ts signInLanding is '/app' in every case), so Google sign-in lands on /app with or without a search
    // and whether or not the home page sent the visitor; the from=home marker is still set only from there and used once.
    assert.equal(await signIn('new-home@example.test', 'g-h1'), 'https://staging.dazl.ai/app', 'no search yet: the app, whose Home is the search box')
    search('new-home@example.test')
    assert.equal(await signIn('new-home@example.test', 'g-h1'), 'https://staging.dazl.ai/app', 'an account with a search: the app, whatever the home page site does')
    assert.equal(await signIn('new-home@example.test', 'g-h1', true), 'https://staging.dazl.ai/app', 'sent over by the home page: the app as well')
    // another workspace's search is not this account's
    assert.equal(await signIn('other-home@example.test', 'g-h2'), 'https://staging.dazl.ai/app')
    // a spoofed marker value is not the fixed word
    idEmail = 'new-home@example.test'; idSub = 'g-h1'
    const s = await start.GET(req('https://staging.dazl.ai/api/auth/google?from=https%3A%2F%2Fevil.example'))
    assert.ok(!s.headers.getSetCookie().some(c => c.startsWith('dazl_from=')))
    const c = /dazl_oauth=([^;]+)/.exec(s.headers.getSetCookie().join('\n'))![1]
    const [state, n] = c.split('.'); nonce = n
    const forged = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=h&state=${state}`, `dazl_oauth=${c}; dazl_from=https%3A%2F%2Fevil.example`))
    assert.equal(forged.headers.get('location'), 'https://staging.dazl.ai/app', 'only the fixed word counts; the landing is never taken from the cookie')
    // Link Google with no return page (the home page's own Link Google): back to the form, with the result where that page can read it
    const noNext = await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?error=access_denied', 'dazl_return=link; dazl_link_next=https%3A%2F%2Fevil.example'))
    // 1b84be2f: the search form is the app's own (SEARCH_FORM_HREF '/app#new-search'); the result cookie keeps path '/', which that page receives too
    assert.equal(noNext.headers.get('location'), 'https://staging.dazl.ai/app#new-search'); assert.equal(linkResultHome(noNext), 'failed'); assert.equal(linkResult(noNext), '', 'not scoped to /app: path / covers the form')
    // ...and one that names an app page still goes there, with the app-scoped cookie
    const withNext = await callback.GET(req('https://staging.dazl.ai/api/auth/callback/google?error=access_denied', 'dazl_return=link; dazl_link_next=%2Fapp%2Fsettings'))
    assert.equal(withNext.headers.get('location'), 'https://staging.dazl.ai/app/settings#account'); assert.equal(linkResult(withNext), 'failed')
    // re-authenticating from Settings still lands on Settings
    idEmail = 'new-home@example.test'; idSub = 'g-h1'
    const s3 = await start.GET(req('https://staging.dazl.ai/api/auth/google?reauth=1'))
    const c3 = /dazl_oauth=([^;]+)/.exec(s3.headers.getSetCookie().join('\n'))![1]
    const [state3, n3] = c3.split('.'); nonce = n3
    const back = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=h&state=${state3}`, `dazl_oauth=${c3}; dazl_return=settings`))
    assert.equal(back.headers.get('location'), 'https://staging.dazl.ai/app/settings')
    // any other value is off
    process.env.HOME_SEARCH_FORM = '1'
    assert.equal(await signIn('other-home@example.test', 'g-h2', true), 'https://staging.dazl.ai/app')
  } finally { delete process.env.HOME_SEARCH_FORM }
})

test('#2253 #2259 #2252 Google sign-in returns to billing without opening checkout or overriding reauthentication', async () => {
  setEnv(STAGING)
  for (const [extra, path] of [
    ['dazl_billing_return=billing', '/app/billing'],
    ['dazl_billing_return=billing_success', '/app/settings?billing=success'],
    ['dazl_billing_return=billing; dazl_return=settings', '/app/settings'],
    ['dazl_billing_return=unrecognized', '/app'],
  ]) {
    const s = await start.GET(req('https://staging.dazl.ai/api/auth/google'))
    const cookie = s.cookies.get('dazl_oauth')!.value
    const [state, n] = cookie.split('.'); nonce = n
    const r = await callback.GET(req(`https://staging.dazl.ai/api/auth/callback/google?code=c&state=${state}`, `dazl_oauth=${cookie}; ${extra}`))
    assert.equal(r.headers.get('location'), STAGING.PUBLIC_BASE_URL + path)
    assert.equal(r.cookies.get('dazl_billing_return')?.maxAge, 0)
  }
})
