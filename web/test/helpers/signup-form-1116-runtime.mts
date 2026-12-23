// #1116: the sign-up form posted NATIVELY (its script never hydrated it: slow, failed or stale bundle, or no JavaScript).
// The real route answers a form-encoded post with a redirect that says what happened, creates the account exactly as the
// scripted path does, never puts a field value in a URL, and refuses a cross-site or Origin-less form. No mail leaves the process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { signUpFormError, signUpFormRedirect, SIGN_UP_FORM_ERRORS } from '../../lib/signup-form-fallback.ts'

globalThis.fetch = (async (u: unknown) => { throw new Error(`Unexpected network call ${String(u)}`) }) as typeof fetch
process.env.SYSTEM_MAIL_SMTP_URL = 'smtp://fixture.invalid'; process.env.SYSTEM_MAIL_FROM = 'fixture@example.test'
process.env.DAZL_MASTER_KEY = randomBytes(32).toString('base64')
const { signUpStamp } = await import('../../lib/signup-stamp.ts')
const { setTransportForTests } = await import('../../lib/system-mail.ts')
const raw = new Database(':memory:'); migrateAllSqlite(raw); setScanDb(raw)
const sentTo: string[] = []
setTransportForTests(async m => { sentTo.push(m.to) })
const signup = await import('../../app/api/auth/signup/route.ts')

let ip = 0
// form_stamp: the hidden field the sign-up page renders (#2259), posted with the visible ones
const FIELDS = { name: 'Dana Lee', email: 'dana@fixture-1116.test', business_name: 'Fixture Co', password: 'fixture-pass-1116-a1', form_stamp: signUpStamp() }
const formReq = (fields: Record<string, string>, headers: Record<string, string> = {}) => new NextRequest('http://localhost/api/auth/signup', {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'localhost', origin: 'http://localhost', 'x-forwarded-for': `10.11.0.${++ip}`, ...headers }, body: new URLSearchParams(fields).toString() })
const users = () => (raw.prepare('SELECT count(*) AS n FROM users').get() as { n: number }).n
// an empty value (a blank stamp) is in every address, so only a value with characters can leak
const noValues = (loc: string, fields: Record<string, string>) => { for (const v of Object.values(fields)) if (v) assert.equal(decodeURIComponent(loc).includes(v), false, `no field value in the redirect address: ${loc}`) }

test('#1116 a native form post creates the account and redirects to "check your email", with no field value in the address', async () => {
  const res = await signup.POST(formReq(FIELDS))
  assert.equal(res.status, 303, 'a 303, so a reload never re-posts the form')
  const loc = res.headers.get('location')!
  assert.equal(loc, '/sign-up?sent=1', 'a relative address: the browser resolves it against the site it posted to, never the server\'s internal origin')
  noValues(loc, FIELDS)
  const u = raw.prepare('SELECT email, name, business_name FROM users WHERE email = ?').get(FIELDS.email) as { email: string; name: string; business_name: string } | undefined
  assert.deepEqual(u, { email: FIELDS.email, name: 'Dana Lee', business_name: 'Fixture Co' }, 'the account is made from the posted fields, as the scripted form makes it')
  assert.deepEqual(sentTo, [FIELDS.email], 'the confirmation link is sent')
})

test('#1116 native post errors come back as a code, never the values; nothing is created', async () => {
  const before = users()
  for (const [fields, code] of [[{ ...FIELDS, email: 'not-an-email' }, 'email'], [{ ...FIELDS, email: 'p@fixture-1116.test', password: 'short' }, 'password'], [{ ...FIELDS, email: 'q@fixture-1116.test', password: 'lettersonlylong' }, 'password']] as const) {
    const res = await signup.POST(formReq(fields))
    assert.equal(res.status, 303)
    const loc = res.headers.get('location')!
    assert.equal(loc, `/sign-up?error=${code}`); noValues(loc, fields)
  }
  assert.equal(users(), before, 'no account from a refused post')
  // the page's words for each code; an unknown or hostile code says nothing
  assert.equal(signUpFormError('email'), 'Enter a valid email address'); assert.match(signUpFormError('password'), /10 to 200 characters/); assert.match(signUpFormError('origin'), /could not verify/)
  assert.equal(signUpFormError('<script>'), ''); assert.equal(signUpFormError(['email']), ''); assert.equal(signUpFormError('constructor'), ''); assert.equal(signUpFormError(undefined), '')
  assert.deepEqual(Object.keys(SIGN_UP_FORM_ERRORS).sort(), ['email', 'exists', 'failed', 'origin', 'password', 'rate', 'stale', 'unavailable'])
})

test('#1116 a cross-site or Origin-less form post is refused and creates nothing (login CSRF stays closed, #1095)', async () => {
  const before = users()
  for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }, { origin: '' }]) {
    const fields = { ...FIELDS, email: `x${ip}@fixture-1116.test` }
    const res = await signup.POST(formReq(fields, headers))
    assert.equal(res.status, 303); assert.equal(res.headers.get('location'), '/sign-up?error=origin')
    assert.equal(res.headers.get('set-cookie'), null, 'no session cookie')
  }
  assert.equal(users(), before)
  // a JSON post is unchanged: JSON in, JSON out, and a form-typed body is not accepted as JSON
  const json = await signup.POST(new NextRequest('http://localhost/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost', 'x-forwarded-for': '10.12.0.1' }, body: JSON.stringify({ ...FIELDS, email: 'json@fixture-1116.test' }) }))
  assert.equal(json.status, 200); assert.equal((await json.json()).check_email, true)
  const text = await signup.POST(new NextRequest('http://localhost/api/auth/signup', { method: 'POST', headers: { 'content-type': 'text/plain', host: 'localhost', origin: 'http://localhost', 'x-forwarded-for': '10.12.0.2' }, body: 'x' }))
  assert.equal(text.status, 400, 'any other content type is still refused')
})

// #2259: the December script's fields, posted natively without the page's stamp (or with one the page did not issue)
test('#2259 a native post without the page\'s stamp goes back to the page with ?error=stale and makes or sends nothing', async () => {
  const before = users(), mailed = sentTo.length
  const { form_stamp: _, ...december } = { ...FIELDS, name: 'Test User', business_name: 'Test Company', email: 'script@fixture-1116.test' }
  for (const fields of [december, { ...december, form_stamp: '' }, { ...december, form_stamp: `${Math.floor(Date.now() / 1000)}.${'A'.repeat(32)}` }]) {
    const res = await signup.POST(formReq(fields))
    assert.equal(res.status, 303); assert.equal(res.headers.get('location'), '/sign-up?error=stale'); noValues(res.headers.get('location')!, fields)
  }
  assert.equal(users(), before, 'no account'); assert.equal(sentTo.length, mailed, 'no mail')
  assert.equal(signUpFormError('stale'), 'This sign-up page is out of date. Reload it and try again.')
})

test('#1116 the same address posted again natively gets the same "check your email" answer (no account enumeration)', async () => {
  const before = users()
  const res = await signup.POST(formReq(FIELDS))
  assert.equal(res.status, 303); assert.equal(res.headers.get('location'), '/sign-up?sent=1')
  assert.equal(users(), before, 'no second account')
  console.log('SIGNUP FORM 1116 ok')
})

// GetFoolish/dazl-qa#6: a native post that signs the person in lands where the scripted path lands, as a relative
// Location: the app. 1b84be2f (#2197) put the signed-in search in /app and made signInLanding the app in every case, so
// HOME_SEARCH_FORM=on no longer sends a new account to the home page site's form. A browser carrying a preview claim
// still goes on to claim it.
test('qa#6 a native post that signs in lands on the app, with or without the home page site (1b84be2f); a preview claim still wins', () => {
  const req = formReq(FIELDS)
  const signedIn = signUpFormRedirect(req, 'signed_in')
  assert.equal(signedIn.status, 303); assert.equal(signedIn.headers.get('location'), '/app')
  assert.equal(signUpFormRedirect(req, 'signed_in_claim').headers.get('location'), '/preview/claim')
  try {
    process.env.HOME_SEARCH_FORM = 'on'
    const home = signUpFormRedirect(req, 'signed_in')
    assert.equal(home.status, 303); assert.equal(home.headers.get('location'), '/app', 'on: the signed-in search is in the app (1b84be2f)')
    assert.equal(signUpFormRedirect(req, 'signed_in_claim').headers.get('location'), '/preview/claim')
    assert.equal(signUpFormRedirect(req, 'sent').headers.get('location'), '/sign-up?sent=1')
    process.env.HOME_SEARCH_FORM = 'true'
    assert.equal(signUpFormRedirect(req, 'signed_in').headers.get('location'), '/app', 'any value but "on" is off')
  } finally { delete process.env.HOME_SEARCH_FORM }
})
