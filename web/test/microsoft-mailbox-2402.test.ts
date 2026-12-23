// #2402: an Outlook.com or Microsoft 365 mailbox connects with Microsoft sign-in, sends approved emails, and has replies,
// opt-outs and bounces read, by the same send and read code as a mailbox connected with an app password. Microsoft's
// token endpoint is a stub that answers in the shapes Microsoft documents
// (learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow); the IMAP server is the in-process one the
// app-password tests use; no socket is opened and no DNS is asked.
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { sqliteDb } from '../lib/db/client.ts'
import { completeMicrosoftSignIn, microsoftAccessToken, microsoftConfigured, MicrosoftSignInError, MICROSOFT_IMAP_SCOPE, MICROSOFT_SMTP_SCOPE, startMicrosoftSignIn } from '../lib/email/microsoft-sign-in.ts'
import { disconnectSmtpMailbox, microsoftCredentialContext, ownMailboxSignIn, removeImapSettings, savedIncoming, saveMicrosoftMailbox, smtpMailboxStatus, imapMailboxStatus } from '../lib/email/smtp-store.ts'
import { decryptSecret } from '../lib/secrets.ts'
import { openImap, ImapError, type ImapDial } from '../lib/email/imap-client.ts'
import { syncImapReplies } from '../lib/email/imap-monitor.ts'
import type { SendingTransport, SmtpOptions } from '../lib/email/smtp-connect.ts'
import { acceptReadConsent } from '../lib/outreach/replies.ts'
import { isSuppressed } from '../lib/outreach/service.ts'
import { readyMailbox } from '../lib/outreach/mailbox.ts'
import { replyReadAuthority } from '../lib/outreach/store.ts'
import { bounce, connect, imapServer, lookup, master, NOW, reply, sendOne, setup, type Mail } from './helpers/imap-mailbox.ts'

const ENV = { MICROSOFT_CLIENT_ID: '3f1c2a7e-5b8d-4e2f-9a61-0c7d4b2e8f13', MICROSOFT_CLIENT_SECRET: 'client-secret-value', PUBLIC_BASE_URL: 'https://app.test' }
const ADDRESS = 'pat@acme.example' // the address the helper's messages are written to
const WORK_TENANT = '5c3e1a2b-7d4f-4e8a-9b6c-1f2e3d4c5b6a'
const PERSONAL_TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad'
const ACCESS = 'eyJ0eXAiOiJKV1QiLCJub25jZSI6IkF3QUJBQUFBdlBNMSJ9.eyJhdWQiOiJodHRwczovL291dGxvb2sub2ZmaWNlLmNvbSJ9.c2lnbmF0dXJl'
const REFRESH = '0.AXEAv4j5cvGGr0GRqy180BHbR-4WMeDH7nZPg4R4b9ORaVZxAAA.AgABAAEAAAD--DLA3VO7QrddgJg7WevrAgDs_wUA9P8'
const SCOPE = `${MICROSOFT_IMAP_SCOPE} ${MICROSOFT_SMTP_SCOPE}`
const idToken = (claims: Record<string, string>) => ['eyJ0eXAiOiJKV1QiLCJhbGciOiJSUzI1NiJ9', Buffer.from(JSON.stringify({ ver: '2.0', iss: `https://login.microsoftonline.com/${claims.tid}/v2.0`, ...claims })).toString('base64url'), 'c2ln'].join('.')
const WORK_ID = idToken({ tid: WORK_TENANT, preferred_username: ADDRESS, email: ADDRESS })

// Microsoft's token endpoint: each call is recorded with its form, and answered by `answer`.
function tokenEndpoint(answer: (form: URLSearchParams) => { status: number; body: unknown }) {
  const calls: { url: string; form: URLSearchParams }[] = []
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const form = new URLSearchParams(String(init?.body))
    calls.push({ url: String(url), form })
    const a = answer(form)
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json; charset=utf-8' } })
  }) as typeof fetch
  return { calls, fetchImpl }
}
const granted = (over: Record<string, unknown> = {}) => ({ status: 200, body: { token_type: 'Bearer', scope: SCOPE, expires_in: 4307, ext_expires_in: 4307, access_token: ACCESS, refresh_token: REFRESH, id_token: WORK_ID, ...over } })
const invalidGrant = { status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS70000: The provided value for the code parameter is not valid.', error_codes: [70000] } }

// The in-process IMAP server, answering XOAUTH2 the way Exchange Online does: OK for the expected address and token, a
// tagged NO otherwise. Everything else is the shared server's.
const XOAUTH2 = /^AUTHENTICATE XOAUTH2 (\S+)$/
function microsoftImap(mail: Mail[], token = ACCESS, user = ADDRESS) {
  const signIns: string[] = []
  const server = imapServer({ uidValidity: 14, mail, answer: (cmd, tag) => {
    const m = XOAUTH2.exec(cmd)
    if (!m) return undefined
    const said = Buffer.from(m[1], 'base64').toString('utf8')
    signIns.push(said)
    return said === `user=${user}\x01auth=Bearer ${token}\x01\x01` ? `${tag} OK AUTHENTICATE completed.\r\n` : `${tag} NO AUTHENTICATE failed.\r\n`
  } })
  return { ...server, signIns }
}

// The outgoing server's sign-in check, as nodemailer's verify() makes it: records what it was given to sign in with.
// false: the server refuses the token, as nodemailer reports it; 'down': the connection fails before any sign-in.
function smtpCheck(accepts: boolean | 'down') {
  const seen: SmtpOptions[] = []
  const refusal = accepts === 'down' ? Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' }) : Object.assign(new Error('535 5.7.139 Authentication unsuccessful'), { code: 'EAUTH', responseCode: 535 })
  return { seen, connect: (options: SmtpOptions) => { seen.push(options); return { verify: async () => { if (accepts !== true) throw refusal; return true }, close: () => {} } } }
}

function signInDb() {
  const db = setup()
  const state = (url: string) => new URL(url).searchParams.get('state')!
  return { db, store: sqliteDb(db), state }
}

const realFetch = globalThis.fetch
const savedEnv = { id: process.env.MICROSOFT_CLIENT_ID, secret: process.env.MICROSOFT_CLIENT_SECRET }
afterEach(() => {
  globalThis.fetch = realFetch
  if (savedEnv.id === undefined) delete process.env.MICROSOFT_CLIENT_ID; else process.env.MICROSOFT_CLIENT_ID = savedEnv.id
  if (savedEnv.secret === undefined) delete process.env.MICROSOFT_CLIENT_SECRET; else process.env.MICROSOFT_CLIENT_SECRET = savedEnv.secret
})

test('#2402 Microsoft sign-in starts at the endpoint for work and personal accounts, with PKCE and a one-time state bound to the workspace, and only on a server with a Microsoft app', async () => {
  const { db } = signInDb()
  assert.equal(microsoftConfigured({}), false)
  assert.equal(microsoftConfigured({ MICROSOFT_CLIENT_ID: ENV.MICROSOFT_CLIENT_ID }), false)
  assert.equal(microsoftConfigured(ENV), true)
  await assert.rejects(startMicrosoftSignIn(db, 'A', { env: {} }), (e: unknown) => e instanceof MicrosoftSignInError && e.failure === 'config')

  const url = new URL(await startMicrosoftSignIn(db, 'A', { env: ENV, now: NOW }))
  assert.equal(`${url.origin}${url.pathname}`, 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize')
  const q = url.searchParams
  assert.equal(q.get('client_id'), ENV.MICROSOFT_CLIENT_ID)
  assert.equal(q.get('redirect_uri'), 'https://app.test/api/microsoft/callback')
  assert.equal(q.get('response_type'), 'code')
  assert.deepEqual(q.get('scope')!.split(' ').sort(), ['email', 'https://outlook.office.com/IMAP.AccessAsUser.All', 'https://outlook.office.com/SMTP.Send', 'offline_access', 'openid'])
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.match(q.get('code_challenge')!, /^[A-Za-z0-9_-]{43}$/)
  // the state is kept only as a hash, for this workspace, for ten minutes
  const rows = db.prepare('SELECT state_hash, tenant_id, expires_at FROM oauth_states').all() as { state_hash: string; tenant_id: string; expires_at: number }[]
  assert.equal(rows.length, 1)
  assert.equal(rows[0].tenant_id, 'A')
  assert.equal(rows[0].expires_at, NOW + 600)
  assert.ok(!rows[0].state_hash.includes(q.get('state')!))
})

test('#2402 the return from Microsoft saves the mailbox only after its outgoing and incoming servers took the new token, keeps only the sealed refresh token, and replaces an app-password mailbox', async () => {
  const { db, store, state } = signInDb()
  await connect(db) // the workspace sent from an app-password mailbox before
  const ms = tokenEndpoint(() => granted())
  const smtp = smtpCheck(true)
  const imap = microsoftImap([])
  const deps = { env: ENV, fetchImpl: ms.fetchImpl, master, now: NOW, lookup, smtpConnect: smtp.connect, imap: { dial: imap.dial } }
  const started = state(await startMicrosoftSignIn(db, 'A', deps))

  const done = await completeMicrosoftSignIn(db, 'A', 'M.C105_BAY.2.U.code', started, deps)
  assert.deepEqual({ email: done.email, reading: done.reading }, { email: ADDRESS, reading: true })
  // the code was redeemed with the verifier kept for this state, at Microsoft's token endpoint
  assert.equal(ms.calls.length, 1)
  assert.equal(ms.calls[0].url, 'https://login.microsoftonline.com/common/oauth2/v2.0/token')
  assert.equal(ms.calls[0].form.get('grant_type'), 'authorization_code')
  assert.equal(ms.calls[0].form.get('code'), 'M.C105_BAY.2.U.code')
  assert.match(ms.calls[0].form.get('code_verifier')!, /^[A-Za-z0-9_-]{43}$/)
  // dazl signed in to Microsoft 365's outgoing server as the address, with the token, over STARTTLS on 587
  assert.equal(smtp.seen.length, 1)
  assert.deepEqual(smtp.seen[0].auth, { type: 'OAuth2', user: ADDRESS, accessToken: ACCESS })
  assert.deepEqual([smtp.seen[0].tls.servername, smtp.seen[0].port, smtp.seen[0].requireTLS], ['smtp.office365.com', 587, true])
  // and to the incoming server with SASL XOAUTH2, opening the inbox read-only and nothing more
  assert.deepEqual(imap.signIns, [`user=${ADDRESS}\x01auth=Bearer ${ACCESS}\x01\x01`])
  assert.deepEqual(imap.endpoints.map(e => e.servername), ['outlook.office365.com'])
  assert.deepEqual(imap.commands.map(c => c.split(' ')[1]), ['AUTHENTICATE', 'EXAMINE', 'LOGOUT'])

  // one own mailbox: the app-password one is gone, the Microsoft one sends and reads from Microsoft's servers
  assert.deepEqual(db.prepare('SELECT provider, smtp_host, smtp_username, imap_host, imap_port, imap_password_encrypted FROM mailbox_connections WHERE tenant_id = ?').all('A'),
    [{ provider: 'outlook', smtp_host: 'smtp.office365.com', smtp_username: ADDRESS, imap_host: 'outlook.office365.com', imap_port: 993, imap_password_encrypted: null }])
  assert.equal(await ownMailboxSignIn(store, 'A'), 'microsoft')
  assert.deepEqual(await smtpMailboxStatus(store, 'A'), { id: done.id, host: 'smtp.office365.com', port: 587, username: ADDRESS })
  assert.equal((await imapMailboxStatus(store, 'A'))?.host, 'outlook.office365.com')
  assert.deepEqual(readyMailbox(db, 'A'), { kind: 'smtp', email: ADDRESS })
  // neither token is stored in the clear; the access token is not stored at all
  const sealed = (db.prepare('SELECT smtp_password_encrypted AS s FROM mailbox_connections WHERE id = ?').get(done.id) as { s: string }).s
  assert.ok(!sealed.includes(REFRESH) && !sealed.includes(ACCESS))
  // the state was used up: the same return again saves nothing
  await assert.rejects(completeMicrosoftSignIn(db, 'A', 'M.C105_BAY.2.U.code', started, deps), (e: unknown) => e instanceof MicrosoftSignInError && e.failure === 'state')
  assert.equal(ms.calls.length, 1)
})

test('#2402 a sign-in another workspace started, a refused code, sending not granted or an outgoing server that refuses the token saves nothing; a refused incoming server saves the mailbox for sending only', async () => {
  const fails = async (answer: Parameters<typeof tokenEndpoint>[0], smtpAccepts: boolean | 'down', failure: string, startedBy = 'A', returnedAt = NOW) => {
    const { db, state } = signInDb()
    const ms = tokenEndpoint(answer)
    const deps = { env: ENV, fetchImpl: ms.fetchImpl, master, now: NOW, lookup, smtpConnect: smtpCheck(smtpAccepts).connect, imap: { dial: microsoftImap([]).dial } }
    const started = state(await startMicrosoftSignIn(db, startedBy, deps))
    await assert.rejects(completeMicrosoftSignIn(db, 'A', 'code', started, { ...deps, now: returnedAt }), (e: unknown) => e instanceof MicrosoftSignInError && e.failure === failure, failure)
    assert.deepEqual(db.prepare('SELECT id FROM mailbox_connections').all(), [], failure)
  }
  await fails(() => granted(), true, 'state', 'B')
  await fails(() => granted(), true, 'state', 'A', NOW + 601) // the ten minutes ran out
  await fails(() => invalidGrant, true, 'refused')
  await fails(() => granted({ scope: MICROSOFT_IMAP_SCOPE }), true, 'refused')
  await fails(() => granted({ refresh_token: undefined }), true, 'refused')
  await fails(() => granted({ id_token: idToken({ tid: WORK_TENANT, preferred_username: 'pat' }) }), true, 'no_address')
  await fails(() => granted(), false, 'smtp_refused')
  // an outgoing server that cannot be reached is not one that refused: nobody is told to ask an administrator
  await fails(() => granted(), 'down', 'unavailable')
  await fails(() => ({ status: 503, body: { error: 'temporarily_unavailable' } }), true, 'unavailable')
  // Microsoft refusing this server's own app (a wrong or expired client secret) is the server's set-up, not the person's
  await fails(() => ({ status: 401, body: { error: 'invalid_client', error_description: 'AADSTS7000222: The provided client secret keys are expired.', error_codes: [7000222] } }), true, 'config')

  // IMAP turned off for the mailbox: it is saved, sending only, with no incoming server
  const { db, store, state } = signInDb()
  const ms = tokenEndpoint(() => granted())
  const refusing = microsoftImap([], 'another-token')
  const deps = { env: ENV, fetchImpl: ms.fetchImpl, master, now: NOW, lookup, smtpConnect: smtpCheck(true).connect, imap: { dial: refusing.dial } }
  const done = await completeMicrosoftSignIn(db, 'A', 'code', state(await startMicrosoftSignIn(db, 'A', deps)), deps)
  assert.equal(done.reading, false)
  assert.equal(await imapMailboxStatus(store, 'A'), null)
  assert.deepEqual(readyMailbox(db, 'A'), { kind: 'smtp', email: ADDRESS })

  // a personal account sends through Outlook.com's own outgoing server
  const personal = signInDb()
  const smtp = smtpCheck(true)
  const pms = tokenEndpoint(() => granted({ id_token: idToken({ tid: PERSONAL_TENANT, preferred_username: 'owner@outlook.example', email: 'Owner@outlook.example' }) }))
  const pdeps = { env: ENV, fetchImpl: pms.fetchImpl, master, now: NOW, lookup, smtpConnect: smtp.connect, imap: { dial: microsoftImap([], ACCESS, 'owner@outlook.example').dial } }
  const p = await completeMicrosoftSignIn(personal.db, 'A', 'code', personal.state(await startMicrosoftSignIn(personal.db, 'A', pdeps)), pdeps)
  assert.deepEqual({ email: p.email, reading: p.reading, host: smtp.seen[0].tls.servername }, { email: 'owner@outlook.example', reading: true, host: 'smtp-mail.outlook.com' })
})

// A workspace whose own mailbox is a Microsoft one, on a server with the Microsoft app.
async function microsoftWorkspace() {
  const db = setup()
  process.env.MICROSOFT_CLIENT_ID = ENV.MICROSOFT_CLIENT_ID
  process.env.MICROSOFT_CLIENT_SECRET = ENV.MICROSOFT_CLIENT_SECRET
  const id = await saveMicrosoftMailbox(sqliteDb(db), 'A', { email: ADDRESS, smtp: { host: 'smtp.office365.com', port: 587 }, imap: { host: 'outlook.office365.com', port: 993 }, refreshToken: REFRESH }, master)
  return { db, id }
}
const ROTATED = '0.AXEAv4j5cvGGr0GRqy180BHbR-rotated-AgABAAEAAAD--DLA3VO7QrddgJg7WevrAgDs_wUA9P8'

test('#2402 an approved email leaves through Microsoft\'s outgoing server signed in with a fresh token, and Microsoft\'s new refresh token is kept', async () => {
  const { db, id } = await microsoftWorkspace()
  const ms = tokenEndpoint(() => granted({ refresh_token: ROTATED, id_token: undefined }))
  globalThis.fetch = ms.fetchImpl
  const relayed: { options: SmtpOptions; from: string; raw: string }[] = []
  const smtp = { lookup, connect: (options: SmtpOptions): SendingTransport => ({ sendMail: async m => { relayed.push({ options, from: m.envelope.from, raw: m.raw.toString('utf8') }); return { accepted: [m.envelope.to], messageId: '<relay@relay>' } }, close: () => {} }) }

  const sent = await sendOne(db, 'A', 'lead@leadco.example', { smtp })
  // the token was fetched with the stored refresh token, for the same permissions
  assert.equal(ms.calls.length, 1)
  assert.equal(ms.calls[0].form.get('grant_type'), 'refresh_token')
  assert.equal(ms.calls[0].form.get('refresh_token'), REFRESH)
  assert.match(ms.calls[0].form.get('scope')!, /SMTP\.Send/)
  // the email left the Microsoft mailbox, from its address, signed in with the fresh token
  assert.equal(relayed.length, 1)
  assert.deepEqual(relayed[0].options.auth, { type: 'OAuth2', user: ADDRESS, accessToken: ACCESS })
  assert.equal(relayed[0].options.tls.servername, 'smtp.office365.com')
  assert.equal(relayed[0].from, ADDRESS)
  assert.match(relayed[0].raw, new RegExp(`^Message-ID: <${sent.messageId.replace(/\./g, '\\.')}>`, 'm'))
  // the next use signs in with the refresh token Microsoft handed back
  globalThis.fetch = tokenEndpoint(form => { assert.equal(form.get('refresh_token'), ROTATED); return granted({ refresh_token: ROTATED }) }).fetchImpl
  await sendOne(db, 'A', 'second@leadco.example', { smtp })
  assert.equal(relayed.length, 2)
  assert.equal((db.prepare('SELECT id FROM mailbox_connections WHERE tenant_id = ?').get('A') as { id: string }).id, id)
})

test('#2402 two uses that refresh at once both get a token, and the refresh token kept is the one the first to finish was given', async () => {
  const { db, id } = await microsoftWorkspace()
  let calls = 0
  let releaseSecond!: () => void
  const second = new Promise<void>(r => { releaseSecond = r })
  const fetchImpl = (async () => {
    const n = calls++
    if (n === 1) await second
    const body = granted({ refresh_token: n === 0 ? ROTATED : `${ROTATED}-later`, id_token: undefined }).body
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  const deps = { env: ENV, fetchImpl, master }
  const a = microsoftAccessToken(db, 'A', id, deps)
  const b = microsoftAccessToken(db, 'A', id, deps)
  assert.equal(await a, ACCESS)
  releaseSecond()
  assert.equal(await b, ACCESS)
  assert.equal(calls, 2)
  // the second one read the refresh token the first replaced, so it leaves the first one's in place
  const sealed = (db.prepare('SELECT smtp_password_encrypted AS s FROM mailbox_connections WHERE id = ?').get(id) as { s: string }).s
  assert.equal(decryptSecret(sealed, microsoftCredentialContext('A', id), master), ROTATED)
})

test('#2402 a Microsoft mailbox is replaced by an app-password one, stops being read when its incoming server is removed, and disconnects', async () => {
  const { db, id } = await microsoftWorkspace()
  const store = sqliteDb(db)
  // an app-password save for the same address never inherits Microsoft's incoming server: it takes no app password
  assert.equal(await savedIncoming(store, 'A', ADDRESS), null)
  // reading off: the mailbox still sends, and nothing is read from it
  assert.equal(await removeImapSettings(store, 'A', id), true)
  assert.equal(await imapMailboxStatus(store, 'A'), null)
  assert.deepEqual(readyMailbox(db, 'A'), { kind: 'smtp', email: ADDRESS })
  // disconnecting the shown connection removes it, and no own mailbox is left to send from
  assert.equal(await disconnectSmtpMailbox(store, 'A', id), true)
  assert.equal(readyMailbox(db, 'A'), null)
  // an app-password mailbox saved over a Microsoft one leaves only the app-password one
  const again = await microsoftWorkspace()
  const replaced = await connect(again.db)
  assert.deepEqual(again.db.prepare("SELECT id, provider FROM mailbox_connections WHERE tenant_id = 'A'").all(), [{ id: replaced, provider: 'smtp' }])
  assert.equal(await ownMailboxSignIn(sqliteDb(again.db), 'A'), 'app_password')
})

test('#2402 when Microsoft refuses the stored sign-in, nothing reaches the outgoing server and the send says the mailbox refused the sign-in', async () => {
  const { db } = await microsoftWorkspace()
  globalThis.fetch = tokenEndpoint(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS700082: The refresh token has expired due to inactivity.', error_codes: [700082] } })).fetchImpl
  let opened = 0
  const smtp = { lookup, connect: (): SendingTransport => { opened++; return { sendMail: async m => ({ accepted: [m.envelope.to], messageId: '<x@x>' }), close: () => {} } } }
  await assert.rejects(sendOne(db, 'A', 'lead@leadco.example', { smtp }), { message: 'smtp_sign_in_failed' })
  assert.equal(opened, 0)
  assert.deepEqual(db.prepare('SELECT status, error FROM outreach_messages').get(), { status: 'approved', error: 'smtp_sign_in_failed' })
  // Microsoft not answering is not a refused sign-in: nothing was sent, and the mailbox is said to be unreachable
  const other = await microsoftWorkspace()
  globalThis.fetch = (async () => { throw new TypeError('fetch failed') }) as typeof fetch
  await assert.rejects(sendOne(other.db, 'A', 'lead@leadco.example', { smtp }), { message: 'smtp_unavailable' })
  assert.equal(opened, 0)
  assert.deepEqual(other.db.prepare('SELECT status, error FROM outreach_messages').get(), { status: 'approved', error: 'smtp_unavailable' })
})

test('#2402 replies, opt-outs and bounces in the Microsoft mailbox are read over IMAP with XOAUTH2, only under the read consent, by the app-password mailbox\'s rules', async () => {
  const { db } = await microsoftWorkspace()
  globalThis.fetch = tokenEndpoint(() => granted()).fetchImpl
  const smtp = { lookup, connect: (): SendingTransport => ({ sendMail: async m => ({ accepted: [m.envelope.to], messageId: '<relay@relay>' }), close: () => {} }) }
  const a = await sendOne(db, 'A', 'lead@leadco.example', { smtp })
  const b = await sendOne(db, 'A', 'other@leadco.example', { smtp })
  const c = await sendOne(db, 'A', 'gone@leadco.example', { smtp })
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES ('seq-a', 'A', ?, ?, ?, 'active')").run(a.lead, a.mid, a.email)
  const server = microsoftImap([
    { uid: 31, at: NOW + 60, raw: reply({ refs: `<${a.messageId}>`, text: 'Thanks, tell me more about this.' }) },
    { uid: 32, at: NOW + 90, raw: reply({ refs: `<${b.messageId}>`, text: 'Please remove me from your list.', from: 'other@leadco.example', id: 'CAF=reply2' }) },
    { uid: 33, at: NOW + 120, raw: bounce({ original: `<${c.messageId}>`, recipient: c.email }) },
  ])
  const deps = { master, now: NOW + 3600, lookup, dial: server.dial, resolveMxFor: async () => [] }

  // without the workspace's read consent nothing is opened
  assert.equal((await syncImapReplies(db, 'A', deps)).error, 'reading_not_enabled')
  assert.equal(server.endpoints.length, 0)
  assert.equal(replyReadAuthority(db, 'A'), false)

  acceptReadConsent(db, 'A')
  const r = await syncImapReplies(db, 'A', deps)
  assert.equal(r.error, undefined)
  assert.deepEqual({ replies: r.replies, optOuts: r.optOuts, reviews: r.reviews }, { replies: 2, optOuts: 1, reviews: 1 })
  assert.deepEqual(server.signIns, [`user=${ADDRESS}\x01auth=Bearer ${ACCESS}\x01\x01`])
  assert.deepEqual(server.endpoints.map(e => e.servername), ['outlook.office365.com'])
  const rows = db.prepare("SELECT classification, from_email, outreach_message_id FROM inbound_messages WHERE tenant_id = 'A' ORDER BY classification").all()
  assert.deepEqual(rows, [
    { classification: 'bounce_review', from_email: 'mailer-daemon@mailhost.example', outreach_message_id: c.mid },
    { classification: 'opt_out', from_email: 'other@leadco.example', outreach_message_id: b.mid },
    { classification: 'positive', from_email: 'lead@leadco.example', outreach_message_id: a.mid },
  ])
  assert.deepEqual(db.prepare("SELECT status, stop_reason FROM sequences WHERE id = 'seq-a'").get(), { status: 'replied', stop_reason: 'reply' })
  assert.equal(isSuppressed(db, 'A', 'other@leadco.example'), true)
  // the mailbox that sent is the one being read: sending may rely on its replies
  assert.equal(replyReadAuthority(db, 'A'), true)
})

test('#2402 a Microsoft mailbox whose sign-in is refused is a failed read with the fixed sign-in reason, and Settings says to sign in with Microsoft again', async () => {
  const { db } = await microsoftWorkspace()
  acceptReadConsent(db, 'A')
  globalThis.fetch = tokenEndpoint(() => invalidGrant).fetchImpl
  const server = microsoftImap([])
  const r = await syncImapReplies(db, 'A', { master, now: NOW, lookup, dial: server.dial })
  assert.equal(r.error, 'imap_sign_in_failed')
  assert.equal(server.endpoints.length, 0) // no connection without a token
  const { imapProblemLine } = await import('../lib/email/imap-state-copy.ts')
  const state = (await imapMailboxStatus(sqliteDb(db), 'A'))?.state
  assert.equal(state, 'sign_in')
  assert.match(imapProblemLine(state, 'microsoft')!, /Microsoft refused its sign-in.*Sign in with Microsoft again/)
  assert.doesNotMatch(imapProblemLine(state, 'microsoft')!, /app password/)
  assert.equal(replyReadAuthority(db, 'A'), false)
})

test('#2402 an XOAUTH2 refusal that comes as the server\'s error challenge is answered with an empty line and ends as a refused sign-in, with no token in the error', async () => {
  // Gmail-style servers report a failed XOAUTH2 as a continuation carrying a JSON error before the tagged NO (RFC 7628 3.2.2)
  const written: string[] = []
  const dial: ImapDial = async () => {
    let deliver: (b: Buffer) => void = () => {}
    const send = (s: string) => setImmediate(() => deliver(Buffer.from(s)))
    return {
      write: line => {
        written.push(line)
        if (line.startsWith('A1 AUTHENTICATE XOAUTH2 ')) send(`+ ${Buffer.from('{"status":"401","schemes":"bearer","scope":"https://outlook.office.com/IMAP.AccessAsUser.All"}').toString('base64')}\r\n`)
        else if (line === '\r\n') send('A1 NO AUTHENTICATE failed.\r\n')
      },
      onData: cb => { deliver = cb; send('* OK The Microsoft Exchange IMAP4 service is ready.\r\n') },
      onEnd: () => {},
      close: () => {},
    }
  }
  await assert.rejects(openImap({ host: 'outlook.office365.com', port: 993, username: ADDRESS, accessToken: async () => ACCESS }, { lookup, dial }),
    (e: unknown) => e instanceof ImapError && e.failure === 'sign_in' && !String(e.stack).includes(ACCESS))
  assert.deepEqual(written.map(l => l.startsWith('A1 AUTHENTICATE XOAUTH2 ') ? 'AUTHENTICATE' : l), ['AUTHENTICATE', '\r\n'])
})
