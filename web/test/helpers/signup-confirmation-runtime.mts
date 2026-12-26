// #357 sign-up through the real routes (workspace-session-loader.mjs: real session lookup, per-request cookie jar).
// Sign-up answers the same for a new address and for one that already has an account (status, body, no cookie, about
// the same time); nobody is signed in; an existing address gets a notice instead. An unconfirmed account reaches no app
// route or page, even with a session made before confirmation was required; confirming opens the app; replayed,
// superseded and expired links fail. Malformed input fails closed the same way for every address. No mail leaves the
// process (a test transport writes the outbox) and any outbound fetch fails the run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, scryptSync } from 'node:crypto'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { withJar } from './pg-session-headers.ts'
import { setScanDb } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { createPasswordUser, createSession, getSessionUser, hasLiveSession } from '../../lib/auth-db.ts'
import { resolveUser } from '../../lib/auth-google.ts'
import { getDb } from '../../lib/db/client.ts'
import { sendVerification } from '../../lib/email-ownership.ts'
import { retryAccountMail } from '../../lib/account-mail.ts'
import { signUpStamp, SIGNUP_STAMP_TTL_S } from '../../lib/signup-stamp.ts'

globalThis.fetch = (async (u: unknown) => { throw new Error(`Unexpected network call ${String(u)}`) }) as typeof fetch
process.env.SYSTEM_MAIL_SMTP_URL = 'smtp://fixture.invalid'; process.env.SYSTEM_MAIL_FROM = 'fixture@example.test'
process.env.DAZL_MASTER_KEY = randomBytes(32).toString('base64')
const { setTransportForTests } = await import('../../lib/system-mail.ts')

const raw = new Database(':memory:')
migrateAllSqlite(raw)
setScanDb(raw)
let failMail = false
setTransportForTests(async m => {
  if (failMail) throw Object.assign(new Error('smtp down (fixture)'), { command: 'DATA', responseCode: 451 })
  raw.prepare('INSERT INTO system_mail_outbox (id,user_id,to_email,subject,body,created_at) VALUES (?,?,?,?,?,?)').run(crypto.randomUUID(), 'fixture', m.to, m.subject, m.text, Math.floor(Date.now() / 1000))
})
const signup = await import('../../app/api/auth/signup/route.ts')
const signin = await import('../../app/api/auth/signin/route.ts')
const verify = await import('../../app/api/auth/verify/route.ts')
const email = await import('../../app/api/auth/email/route.ts')
const usage = await import('../../app/api/usage/route.ts')
const { proxy } = await import('../../proxy.ts')

let ip = 0
const req = (path: string, body: unknown, headers: Record<string, string> = {}) => new NextRequest(`http://localhost${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost', 'x-forwarded-for': `10.${(++ip >> 16) & 255}.${(ip >> 8) & 255}.${ip & 255}`, ...headers },
  body: typeof body === 'string' ? body : body instanceof Uint8Array ? Buffer.from(body) : JSON.stringify(body) })
// The sign-up page's stamp (#2259) on an object body, as the page's form posts it; a body that sets its own keeps it.
const stamped = (body: unknown) => body && typeof body === 'object' && !Array.isArray(body) && !(body instanceof Uint8Array) ? { form_stamp: signUpStamp(), ...body } : body
// One sign-up as a browser would send it from the page: a fresh cookie jar; everything the caller can observe comes back.
const signUp = async (body: unknown) => {
  const jar = new Map<string, string>()
  const t0 = performance.now()
  const r = await withJar(jar, () => signup.POST(req('/api/auth/signup', stamped(body))))
  const ms = performance.now() - t0
  return { status: r.status, text: await r.text(), cookie: r.headers.get('set-cookie'), jar: [...jar.keys()], ms }
}
const seen = (r: Awaited<ReturnType<typeof signUp>>) => ({ status: r.status, text: r.text, cookie: r.cookie, jar: r.jar })
const signIn = async (address: unknown, password: unknown) => {
  const jar = new Map<string, string>()
  const r = await withJar(jar, () => signin.POST(req('/api/auth/signin', { email: address, password })))
  return { status: r.status, body: await r.json() as { code?: string; error?: string }, token: jar.get('dazl_session') }
}
const mails = (to: string) => raw.prepare('SELECT subject, body FROM system_mail_outbox WHERE to_email = ? ORDER BY rowid').all(to) as { subject: string; body: string }[]
const links = (to: string) => mails(to).map(m => /\/verify#t=([a-f0-9]{64})/.exec(m.body)?.[1]).filter((t): t is string => !!t)
const count = (sql: string, ...args: unknown[]) => (raw.prepare(sql).get(...args) as { n: number }).n
const userRow = (address: string) => raw.prepare('SELECT id, name, business_name, password_hash, salt, email_verified_at FROM users WHERE email = ?').get(address) as Record<string, unknown> | undefined
const PW = 'a strong password 1'
const NOTICE = 'Someone tried to sign up to dazl with your email'
const verified = (address: string) => (raw.prepare('SELECT email_verified_at AS v FROM users WHERE email = ?').get(address) as { v: number | null }).v !== null
const opened = async (token: unknown) => (await verify.POST(req('/api/auth/verify', { token }))).status
const app = (token: string | undefined, f: () => Promise<Response>) => withJar(new Map(token ? [['dazl_session', token]] : []), f)
const page = async (path: string, token: string) => (await proxy(new NextRequest(`https://dazl.test${path}`, { headers: { cookie: `dazl_session=${token}` } }))).headers.get('location')

// Existing accounts of every kind: confirmed password, unconfirmed password, Google.
const hash = (pw: string, salt: string) => scryptSync(pw, salt, 64).toString('hex')
async function existing(id: string, address: string, confirmed: boolean) {
  await createPasswordUser({ id, email: address, name: `Name ${id}`, business_name: `Biz ${id}`, password_hash: hash('their own password 9', 's'.repeat(32)), salt: 's'.repeat(32) })
  if (confirmed) raw.prepare('UPDATE users SET email_verified_at = 1 WHERE id = ?').run(id)
}

test('sign-up: one answer for a new address and for confirmed, unconfirmed and Google accounts; nobody signed in; the owner hears instead', async () => {
  await existing('K1', 'known@example.test', true)
  await existing('K2', 'pending@example.test', false)
  const g = await resolveUser(await getDb(), { sub: 'g-357', email: 'gee@example.test', name: 'G' })
  assert.ok('user_id' in g)
  const before = { k1: userRow('known@example.test'), k2: userRow('pending@example.test'), g: userRow('gee@example.test') }
  const orgs = count('SELECT count(*) AS n FROM organizations')

  const answers = {
    fresh: await signUp({ email: 'fresh@example.test', password: PW, name: 'F', business_name: 'F Co' }),
    known: await signUp({ email: 'known@example.test', password: PW, name: 'F', business_name: 'F Co' }),
    pending: await signUp({ email: 'pending@example.test', password: PW, name: 'F', business_name: 'F Co' }),
    google: await signUp({ email: 'gee@example.test', password: PW, name: 'F', business_name: 'F Co' }),
    variant: await signUp({ email: '  Known@Example.TEST ', password: PW, name: 'F', business_name: 'F Co' }),
  }
  for (const [k, r] of Object.entries(answers)) assert.deepEqual(seen(r), seen(answers.fresh), k)
  assert.equal(answers.fresh.status, 200)
  assert.deepEqual(JSON.parse(answers.fresh.text), { ok: true, check_email: true, message: 'Check your email for instructions from dazl. If you receive a confirmation link, open it and then sign in.' })
  assert.equal(answers.fresh.cookie, null, 'no Set-Cookie for anyone'); assert.deepEqual(answers.fresh.jar, [])
  assert.equal(count('SELECT count(*) AS n FROM sessions'), 0, 'sign-up makes no session at all')

  // the existing accounts are untouched; only the new address became an (unconfirmed) account with its workspace
  assert.deepEqual({ k1: userRow('known@example.test'), k2: userRow('pending@example.test'), g: userRow('gee@example.test') }, before)
  assert.equal(count('SELECT count(*) AS n FROM users'), 4)
  assert.equal(count('SELECT count(*) AS n FROM organizations'), orgs + 1)
  assert.equal(userRow('fresh@example.test')!.email_verified_at, null)

  // mail: the new address gets its confirmation link; each existing one a notice that carries no link acting on it
  assert.deepEqual(mails('fresh@example.test').map(m => m.subject), ['Confirm your email for dazl'])
  assert.equal(links('fresh@example.test').length, 1)
  for (const [to, n] of [['known@example.test', 2], ['pending@example.test', 1], ['gee@example.test', 1]] as const) {
    assert.deepEqual(mails(to).map(m => m.subject), Array(n).fill(NOTICE), to)
    for (const m of mails(to)) assert.doesNotMatch(m.body, /#t=/, 'a notice is not a capability')
  }
  assert.match(mails('gee@example.test')[0].body, /Continue with Google/)
  assert.match(mails('known@example.test')[0].body, /\/reset/)
  assert.equal(count("SELECT count(*) AS n FROM email_tokens WHERE user_id IN ('K1', 'K2', ?)", g.user_id), 0, 'no token issued for an existing account')
  console.log('SIGNUP SAME ANSWER ok')
})

test('sign-up takes about the same time for a new and an existing address (interleaved, fastest of each)', async () => {
  const N = 9
  for (let i = 0; i < N; i++) await existing(`T${i}`, `taken${i}@example.test`, i % 3 !== 0)
  const confirmed: number[] = [], unconfirmed: number[] = [], unknown: number[] = []
  await signUp({ email: 'warmup@example.test', password: PW })
  for (let i = 0; i < N; i++) {
    const a = await signUp({ email: `taken${i}@example.test`, password: PW })
    const b = await signUp({ email: `new${i}@example.test`, password: PW })
    assert.deepEqual(seen(a), seen(b))
    const kind = i % 3 ? confirmed : unconfirmed
    kind.push(a.ms); unknown.push(b.ms)
  }
  // Load can only add time, so the fastest run of each is closest to what the code costs. Work done for one kind of address and not
  // another (a password hash is about 50 ms) is in every run of that kind, the fastest included. Each kind is compared on its own, so a
  // quick one cannot hide a slow one.
  const mu = Math.min(...unknown)
  for (const [kind, times] of Object.entries({ confirmed, unconfirmed })) {
    const mk = Math.min(...times)
    console.log(`SIGNUP TIMING fastest ${kind}=${mk.toFixed(1)}ms unknown=${mu.toFixed(1)}ms`)
    assert.ok(Math.abs(mk - mu) <= Math.max(15, 0.3 * Math.min(mk, mu)), `${kind} ${mk.toFixed(1)}ms vs unknown ${mu.toFixed(1)}ms`)
  }
})

test('an unconfirmed account reaches no app route or page; confirming opens the app; superseded, expired and replayed links fail', async () => {
  const address = 'newcomer@example.test'
  assert.equal((await signUp({ email: address, password: PW, name: 'N', business_name: 'N Co' })).status, 200)
  const [first] = links(address)
  const id = userRow(address)!.id as string

  // A wrong password: the same 401 as an unknown address. The right one: 403, no session or duplicate link.
  const wrong = await signIn(address, 'not the password 1'), nobody = await signIn('nobody@example.test', 'not the password 1')
  assert.deepEqual([wrong.status, wrong.body], [nobody.status, nobody.body]); assert.equal(wrong.status, 401)
  const early = await signIn(address, PW)
  assert.equal(early.status, 403); assert.equal(early.body.code, 'email_unverified'); assert.equal(early.token, undefined)
  assert.deepEqual(links(address), [first])
  assert.match(String(early.body.error), /request another link/)
  assert.equal((early.body as { resent?: boolean }).resent, false)

  // a session for the unconfirmed account (as an old sign-up made) reaches nothing: API routes, the page gate, /app
  const legacy = await createSession(id)
  assert.equal(await getSessionUser(legacy), null)
  assert.equal(await hasLiveSession(legacy), false)
  assert.equal((await app(legacy, () => email.GET())).status, 401)
  assert.equal((await app(legacy, () => usage.GET(new NextRequest('http://localhost/api/usage')))).status, 401)
  for (const p of ['/app', '/app/settings', '/app/leads']) assert.equal(await page(p, legacy), 'https://dazl.test/sign-in', p)

  // An explicit resend supersedes the first link only after a successful handoff.
  assert.equal(await sendVerification(await getDb(), id), true)
  assert.equal(links(address).length, 2)
  assert.equal(await opened(first), 410); assert.equal(verified(address), false)
  // an expired link: refused, nothing changes
  const second = links(address)[1]
  raw.prepare("UPDATE email_tokens SET expires_at = 1 WHERE user_id = ? AND purpose = 'verify' AND used_at IS NULL").run(id)
  assert.equal(await opened(second), 410); assert.equal(verified(address), false)
  const expired = await signIn(address, PW)
  assert.equal(expired.status, 403, 'still closed')
  assert.match(String(expired.body.error), /We just sent a new confirmation link to this address/)
  assert.equal((expired.body as { resent?: boolean }).resent, true)

  // the newest link confirms, once
  const newest = links(address).at(-1)!
  assert.equal(await opened(newest), 200); assert.equal(verified(address), true)
  assert.equal(await opened(newest), 410, 'replay')
  const inn = await signIn(address, PW)
  assert.equal(inn.status, 200); assert.ok(inn.token)
  // 77016a45: the status also names the account (the name it signed up with), for the first-run greeting
  assert.deepEqual(await (await app(inn.token, () => email.GET())).json(), { email: address, verified: true, google: false, name: 'N' })
  assert.equal((await app(inn.token, () => usage.GET(new NextRequest('http://localhost/api/usage')))).status, 200)
  assert.equal(await page('/app', inn.token!), null, 'the page gate lets a confirmed session through')
  console.log('SIGNUP CONFIRMATION GATE ok')
})

test('malformed input fails closed, the same for a known and an unknown address, and creates or sends nothing', async () => {
  await existing('M1', 'member@example.test', true)
  const users = count('SELECT count(*) AS n FROM users'), outbox = count('SELECT count(*) AS n FROM system_mail_outbox')
  const deep: Record<string, unknown> = {}; let cur = deep; for (let i = 0; i < 500; i++) { cur.x = {}; cur = cur.x as Record<string, unknown> }
  const badBodies: unknown[] = ['{not json', 'null', '[]', '42', '"a string"', JSON.stringify(deep), new Uint8Array([0xff, 0xfe, 0xfd])]
  for (const b of badBodies) assert.equal((await signUp(b)).status, 400, String(b).slice(0, 20))
  const badEmails: unknown[] = [['member@example.test'], { e: 'member@example.test' }, 123, true, null, '', 'a'.repeat(300) + '@example.test', '\ud800@example.test', 'member@example.test\u0000']
  for (const e of badEmails) {
    const r = await signUp({ email: e, password: PW })
    assert.equal(r.status, 400, JSON.stringify(e)?.slice(0, 40)); assert.equal(r.cookie, null)
  }
  const badPasswords: unknown[] = [['a strong password 1'], { p: 1 }, 1234567890, null, true, '', 'short1', 'x'.repeat(201) + '1', 'no digits in this one']
  for (const p of badPasswords) {
    const known = await signUp({ email: 'member@example.test', password: p }), unknown = await signUp({ email: 'stranger@example.test', password: p })
    assert.deepEqual(seen(known), seen(unknown), JSON.stringify(p)?.slice(0, 40)); assert.equal(known.status, 400)
  }
  assert.equal(count('SELECT count(*) AS n FROM users'), users, 'nothing created')
  assert.equal(count('SELECT count(*) AS n FROM system_mail_outbox'), outbox, 'nothing sent')

  // extra and wrong-typed optional fields: ignored; no caller-chosen id, verification or role
  const extra = await signUp({ email: 'extra@example.test', password: PW, id: 'M1', email_verified_at: 1, role: 'owner', name: { evil: 1 }, business_name: 'B'.repeat(10_000) })
  assert.equal(extra.status, 200)
  const row = userRow('extra@example.test')!
  assert.notEqual(row.id, 'M1'); assert.equal(row.email_verified_at, null); assert.equal(row.name, ''); assert.equal(String(row.business_name).length, 150)
  assert.equal(userRow('member@example.test')!.id, 'M1')

  // verification tokens of every wrong shape: 410, nothing confirmed
  for (const t of [undefined, null, 42, [], {}, true, 'g'.repeat(64), 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'a'.repeat(100_000)]) assert.equal(await opened(t), 410, JSON.stringify(t)?.slice(0, 20))
  assert.equal((await verify.POST(req('/api/auth/verify', '{"token":', {}))).status, 410, 'broken JSON')
  assert.equal((await verify.POST(req('/api/auth/verify', { token: links('extra@example.test')[0] }, { 'content-type': 'text/plain' }))).status, 400, 'not JSON: refused before use')
  assert.equal((await verify.POST(req('/api/auth/verify', { token: links('extra@example.test')[0] }, { origin: 'https://evil.example' }))).status, 400, 'cross-origin: refused before use')
  assert.equal(verified('extra@example.test'), false)
  assert.equal(await opened(links('extra@example.test')[0]), 200, 'the refused requests left the link usable')

  // sign-in with wrong-typed fields: the same 401
  for (const [e, p] of [[['member@example.test'], PW], ['member@example.test', { p: 1 }], [null, null], [{}, []]] as const) assert.equal((await signIn(e, p)).status, 401)
  console.log('SIGNUP MALFORMED ok')
})

test('the per-address cap and concurrent sign-ups answer the same and never tell accounts apart; a failed send changes nothing for the caller', async () => {
  await existing('C1', 'capped-known@example.test', true)
  const known: string[] = [], unknown: string[] = []
  for (let i = 0; i < 5; i++) {
    known.push(JSON.stringify(seen(await signUp({ email: 'capped-known@example.test', password: PW }))))
    unknown.push(JSON.stringify(seen(await signUp({ email: 'capped-new@example.test', password: PW }))))
  }
  assert.equal(new Set([...known, ...unknown]).size, 1)
  assert.equal(mails('capped-known@example.test').length, 3, 'three notices, then nothing')
  assert.deepEqual(mails('capped-new@example.test').map(m => m.subject), ['Confirm your email for dazl', NOTICE, NOTICE], 'the same cap for a new address')

  const race = await Promise.all([signUp({ email: 'race@example.test', password: PW }), signUp({ email: 'race@example.test', password: PW })])
  assert.deepEqual(seen(race[0]), seen(race[1]))
  assert.equal(count("SELECT count(*) AS n FROM users WHERE email = 'race@example.test'"), 1)
  assert.deepEqual(mails('race@example.test').map(m => m.subject).sort(), ['Confirm your email for dazl', NOTICE].sort())

  await existing('D1', 'down-known@example.test', true)
  failMail = true
  const down = [await signUp({ email: 'down-known@example.test', password: PW }), await signUp({ email: 'down-new@example.test', password: PW })]
  failMail = false
  assert.deepEqual(seen(down[0]), seen(down[1])); assert.equal(down[0].status, 200)
  // Signing in cannot bypass backoff. The next worker can recover the link without another sign-in.
  const stuck = await signIn('down-new@example.test', PW)
  assert.equal(stuck.status, 403); assert.equal(links('down-new@example.test').length, 0)
  await retryAccountMail(await getDb(), { now: Math.floor(Date.now() / 1000) + 65 })
  assert.equal(links('down-new@example.test').length, 1)
  assert.equal(await opened(links('down-new@example.test')[0]), 200)
  console.log('SIGNUP CAP+RACE ok')
})

test('without mail delivery sign-up is exactly main\'s: the new account is signed in and never locked out; a taken address gets main\'s 400', async () => {
  await existing('N1', 'nomail-known@example.test', true)
  await existing('N2', 'nomail-pending@example.test', false)
  const smtp = process.env.SYSTEM_MAIL_SMTP_URL; delete process.env.SYSTEM_MAIL_SMTP_URL
  try {
    const fresh = await signUp({ email: 'nomail-new@example.test', password: PW, name: 'Q', business_name: 'Q Co' })
    assert.equal(fresh.status, 200); assert.deepEqual(JSON.parse(fresh.text), { ok: true, redirect: '/app' }, 'main\'s answer')
    assert.deepEqual(fresh.jar, ['dazl_session'], 'signed in, as on main')
    const row = raw.prepare('SELECT email_confirmation_required AS f, email_verified_at AS v FROM users WHERE email = ?').get('nomail-new@example.test') as { f: number; v: unknown }
    assert.deepEqual({ ...row }, { f: 0, v: null }, 'no requirement without a way to confirm; nothing marked verified')
    // #2259: the page's stamp is checked only where dazl mails; without a sender a post with none is main's sign-up
    const unstampedJar = new Map<string, string>()
    const unstamped = await withJar(unstampedJar, () => signup.POST(req('/api/auth/signup', { email: 'nomail-unstamped@example.test', password: PW, name: 'Test User', business_name: 'Test Company' })))
    assert.equal(unstamped.status, 200); assert.deepEqual(await unstamped.json(), { ok: true, redirect: '/app' }); assert.deepEqual([...unstampedJar.keys()], ['dazl_session'])
    const known = await signUp({ email: 'nomail-known@example.test', password: PW }), pending = await signUp({ email: 'nomail-pending@example.test', password: PW })
    assert.deepEqual(seen(known), seen(pending)); assert.equal(known.status, 400)
    assert.deepEqual(JSON.parse(known.text), { error: 'We could not create an account with those details. Try signing in instead.' }, 'main\'s 400')
    assert.equal(mails('nomail-known@example.test').length, 0, 'no notice without mail delivery')
    // the account made without mail signs in, keeps its session, and reaches the app
    const back = await signIn('nomail-new@example.test', PW)
    assert.equal(back.status, 200); assert.ok(back.token)
    assert.equal((await app(back.token, () => usage.GET(new NextRequest('http://localhost/api/usage')))).status, 200)
    assert.equal(await page('/app', back.token!), null)
    // a legacy unconfirmed account signs in and keeps working, with no mail configured
    const legacy = await signIn('nomail-pending@example.test', 'their own password 9')
    assert.equal(legacy.status, 200); assert.ok(legacy.token)
    assert.equal(await hasLiveSession(legacy.token), true)
  } finally { process.env.SYSTEM_MAIL_SMTP_URL = smtp }
  console.log('SIGNUP NO-MAIL ok')
})


// GetFoolish/dazl-qa#6: where signing in lands. 1b84be2f (signed-in search, #2197) moved the search composer into /app
// (HomeSearch on app/app/page.tsx) and made lib/search-entry.ts signInLanding the app in every case: signed-in customers
// always search inside the app, and the separate home page site is not a signed-in composer even with HOME_SEARCH_FORM=on.
// So every password sign-in and sign-up answer names /app, whatever the setting, the from marker or the searches.
test('qa#6 the password sign-in and sign-up answers name the landing: /app, the signed-in search, with or without HOME_SEARCH_FORM (1b84be2f)', async () => {
  const smtp = process.env.SYSTEM_MAIL_SMTP_URL; delete process.env.SYSTEM_MAIL_SMTP_URL
  const post = async (route: typeof signin | typeof signup, path: string, body: unknown) => { const r = await withJar(new Map(), () => route.POST(req(path, body))); return { status: r.status, body: await r.json() as Record<string, unknown> } }
  const inn = (extra: Record<string, unknown> = {}, address = 'landing@example.test') => post(signin, '/api/auth/signin', { email: address, password: PW, ...extra })
  try {
    assert.deepEqual(await post(signup, '/api/auth/signup', { email: 'landing@example.test', password: PW, name: 'L', business_name: 'L Co' }), { status: 200, body: { ok: true, redirect: '/app' } })
    assert.deepEqual(await inn(), { status: 200, body: { ok: true, redirect: '/app' } }, 'off: the app')
    assert.deepEqual(await inn({ from: 'home' }), { status: 200, body: { ok: true, redirect: '/app' } }, 'off: the marker changes nothing, there is no such form here')
    process.env.HOME_SEARCH_FORM = 'on'
    assert.deepEqual(await post(signup, '/api/auth/signup', { email: 'landing-new@example.test', password: PW, name: 'N', business_name: 'N Co' }), { status: 200, body: { ok: true, redirect: '/app' } }, 'on: a new account has no search yet, and searches in the app')
    assert.deepEqual(await inn(), { status: 200, body: { ok: true, redirect: '/app' } }, 'on, no search yet: the app\'s own search')
    const id = userRow('landing@example.test')!.id as string
    raw.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location) VALUES ('landing-job', ?, 'x', 'x', 'x')").run(id)
    assert.deepEqual(await inn(), { status: 200, body: { ok: true, redirect: '/app' } }, 'on, with a search: the app')
    assert.deepEqual(await inn({ from: 'home' }), { status: 200, body: { ok: true, redirect: '/app' } }, 'on, sent over by the home page: still the app')
    for (const from of ['https://evil.example', { a: 1 }]) assert.deepEqual(await inn({ from }), { status: 200, body: { ok: true, redirect: '/app' } }, `only the fixed word counts (${JSON.stringify(from)})`)
    assert.deepEqual(await inn({}, 'landing-new@example.test'), { status: 200, body: { ok: true, redirect: '/app' } }, "an account with no search of its own: the app")
    assert.equal((await inn({ from: 'home', password: 'not the password' }, 'landing-new@example.test')).status, 401, 'the marker signs nobody in')
    process.env.HOME_SEARCH_FORM = 'yes'
    assert.deepEqual(await inn({ from: 'home' }, 'landing-new@example.test'), { status: 200, body: { ok: true, redirect: '/app' } }, 'any value but "on" is off')
    console.log('SIGNUP LANDING ok')
  } finally { delete process.env.HOME_SEARCH_FORM; if (smtp) process.env.SYSTEM_MAIL_SMTP_URL = smtp }
})

test('accounts that existed before keep sessions and password sign-in with mail configured; the requirement never reaches them', async () => {
  await existing('E1', 'old-unconfirmed@example.test', false)
  const before = await createSession('E1')
  assert.ok(await getSessionUser(before), 'a session made before the change keeps working')
  assert.equal(await hasLiveSession(before), true)
  assert.equal(await page('/app', before), null)
  assert.equal((await app(before, () => usage.GET(new NextRequest('http://localhost/api/usage')))).status, 200)
  const inn = await signIn('old-unconfirmed@example.test', 'their own password 9')
  assert.equal(inn.status, 200, 'password sign-in as on main'); assert.ok(inn.token)
  assert.equal(links('old-unconfirmed@example.test').length, 0, 'no link pushed at a legacy account')
  assert.deepEqual({ ...(raw.prepare("SELECT email_confirmation_required AS f, email_verified_at AS v FROM users WHERE id = 'E1'").get() as object) }, { f: 0, v: null }, 'not marked verified')
  console.log('SIGNUP LEGACY ok')
})

test('#1095 login CSRF: sign-up and sign-in refuse a cross-site request (a foreign Origin, or a text/plain form body), create nothing and set no session', async () => {
  const users = () => count('SELECT count(*) AS n FROM users')
  const before = users()
  for (const [route, path] of [[signup, '/api/auth/signup'], [signin, '/api/auth/signin']] as const) {
    const body = stamped({ email: `csrf-${path.slice(10)}@example.test`, password: 'correct horse battery 9', name: 'X', business_name: 'X' })
    for (const headers of [{ origin: 'https://evil.example' }, { origin: 'null' }, { 'content-type': 'text/plain' }] as Record<string, string>[]) {
      const r = await route.POST(req(path, body, headers))
      assert.equal(r.status, 400, `${path} ${JSON.stringify(headers)}`)
      assert.ok(!r.headers.getSetCookie().some(c => /^dazl_session=[0-9a-f]/.test(c)), `${path}: no session`)
    }
  }
  assert.equal(users(), before, 'no account was created')
  console.log('SIGNUP LOGIN-CSRF ok')
})

// #2259: from December 13 to 17, 612 sign-ups reached dazl.ai's route without its page: every one named "Test User" of
// "Test Company" and carried no browser time zone (the page's script always sends one), and each address was sent a
// confirmation email. That post, for a new address and a taken one, now makes no account and sends nothing, and so does
// any stamp the page did not issue within the last day under this server's key. The page's own stamp signs up as before.
test('#2259 a sign-up posted straight to the route, as in December, makes no account and sends no mail; the page\'s stamp still signs up', async () => {
  await existing('S1', 'script-known@example.test', true)
  const users = () => count('SELECT count(*) AS n FROM users'), outbox = () => count('SELECT count(*) AS n FROM system_mail_outbox')
  const before = { users: users(), outbox: outbox() }
  const december = (address: string) => ({ email: address, password: PW, name: 'Test User', business_name: 'Test Company' })
  const now = Math.floor(Date.now() / 1000)
  const page = signUpStamp(now)
  const flipped = page.slice(0, -1) + (page.endsWith('A') ? 'B' : 'A')
  const refused = [
    ['no stamp, new address', december('script-new@example.test')],
    ['no stamp, taken address', december('script-known@example.test')],
    ['empty stamp (a page rendered without the key)', { ...december('script-new@example.test'), form_stamp: '' }],
    ['altered signature', { ...december('script-new@example.test'), form_stamp: flipped }],
    ['another server\'s key', { ...december('script-new@example.test'), form_stamp: signUpStamp(now, { ...process.env, DAZL_MASTER_KEY: randomBytes(32).toString('base64') }) }],
    ['older than a day', { ...december('script-new@example.test'), form_stamp: signUpStamp(now - SIGNUP_STAMP_TTL_S - 1) }],
    ['issued in the future', { ...december('script-new@example.test'), form_stamp: signUpStamp(now + 120) }],
    ['not a string', { ...december('script-new@example.test'), form_stamp: [page] }],
  ] as const
  for (const [why, body] of refused) {
    const r = await withJar(new Map(), () => signup.POST(req('/api/auth/signup', body)))
    assert.equal(r.status, 400, why)
    assert.deepEqual(await r.json(), { error: 'This sign-up page is out of date. Reload it and try again.', code: 'stale_form' }, why)
    assert.equal(r.headers.get('set-cookie'), null, `${why}: no session`)
  }
  assert.deepEqual({ users: users(), outbox: outbox() }, before, 'no account was made and no confirmation or notice was sent')
  assert.equal(userRow('script-new@example.test'), undefined)

  // a stamp a full day old still works, so a page left open overnight signs up; the page's own stamp makes the account and its one link
  const dayOld = await withJar(new Map(), () => signup.POST(req('/api/auth/signup', { ...december('script-day@example.test'), form_stamp: signUpStamp(now - SIGNUP_STAMP_TTL_S + 5) })))
  assert.equal(dayOld.status, 200)
  // a page rendered by an instance whose clock runs half a minute ahead of the route's still signs up
  const ahead = await withJar(new Map(), () => signup.POST(req('/api/auth/signup', { ...december('script-ahead@example.test'), form_stamp: signUpStamp(now + 30) })))
  assert.equal(ahead.status, 200)
  const fresh = await withJar(new Map(), () => signup.POST(req('/api/auth/signup', { ...december('script-new@example.test'), form_stamp: page })))
  assert.equal(fresh.status, 200); assert.equal((await fresh.json()).check_email, true)
  assert.deepEqual(mails('script-new@example.test').map(m => m.subject), ['Confirm your email for dazl'])
  assert.equal(users(), before.users + 3)
  console.log('SIGNUP PAGE STAMP ok')
})

test('#2253 #2259 #2252 Review Pro in Dazl survives email confirmation and sign-in, with billing still Free', async () => {
  const { afterSignIn } = await import('../../lib/invite-return.ts')
  const open = (path: string, headers: Record<string, string> = {}) =>
    proxy(new NextRequest('https://dazl.test' + path, { headers: { 'sec-fetch-dest': 'document', ...headers } }))
  const name = 'dazl_billing_return'
  const entry = await open('/app/billing?next=https://elsewhere.example')
  assert.equal(entry.headers.get('location'), 'https://dazl.test/sign-in')
  assert.match(entry.headers.get('cache-control') ?? '', /no-store/)
  const marker = entry.cookies.get(name)
  assert.equal(marker?.value, 'billing')
  assert.equal(marker?.path, '/api/auth')
  assert.equal(marker?.domain, undefined)
  assert.ok(marker?.secure && marker.httpOnly && marker.maxAge === 600)
  for (const headers of [{ purpose: 'prefetch' }, { 'next-router-prefetch': '1' }, { 'sec-fetch-dest': 'image' }] as Record<string,string>[]) {
    assert.equal((await open('/app/billing', headers)).cookies.get(name), undefined, 'a background request cannot select a plan')
  }
  assert.equal((await open('/app/settings?billing=other')).cookies.get(name), undefined)
  const email = 'review-pro@example.test', password = PW
  const jar = new Map<string, string>()
  const credentials = { email, password }
  const attempt = (value: string) => withJar(jar, () => signin.POST(req('/api/auth/signin', credentials, { cookie: name + '=' + value })))
  const created = await withJar(jar, () => signup.POST(req('/api/auth/signup', stamped(credentials), { cookie: name + '=' + marker.value })))
  assert.equal((await created.json()).check_email, true)
  assert.ok(!created.cookies.has(name))
  const pending = await attempt(marker.value)
  assert.equal(pending.status, 403)
  assert.ok(!pending.cookies.has(name), 'keep the billing page through a failed attempt')
  assert.equal(await opened(links(email)[0]), 200)
  for (const [path, value] of [['/app/billing', marker.value], ['/app/settings?billing=success', 'billing_success'], ['/app/settings?billing=cancelled', 'billing_cancelled']]) {
    assert.equal((await open(path)).cookies.get(name)?.value, value)
    const signed = await attempt(value)
    assert.equal(signed.status, 200)
    assert.equal(signed.cookies.get(name)?.maxAge, 0, 'consume after sign-in only')
    const body = await signed.json()
    assert.equal(afterSignIn(body.resume, body.redirect), path)
    const token = jar.get('dazl_session')
    const plan = await app(token, () => usage.GET(new NextRequest('http://localhost/api/usage')))
    assert.equal(plan.status, 200)
    const u = await plan.json()
    assert.equal(u.can_manage_billing, true)
    assert.equal(u.plan, 'free', 'a return URL never grants Pro')
  }
  const invalid = await (await attempt('https://elsewhere.example')).json()
  assert.equal(afterSignIn(invalid.resume, invalid.redirect), '/app')
})
