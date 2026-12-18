import assert from 'node:assert/strict'
import { createPasswordUser } from '../lib/auth-db.ts'
import { deliverAccountLink, queueAccountLink, retryAccountMail } from '../lib/account-mail.ts'
import type { Db } from '../lib/db/client.ts'
import { requestReset, resetPassword, sendVerification, verifyEmail } from '../lib/email-ownership.ts'
import { setTransportForTests, outboxReadiness, type Transport } from '../lib/system-mail.ts'
import { bothEngines } from './helpers/engines.ts'

const NOW = 1_800_000_000
const next = { password_hash: 'changed', salt: 'fresh' }
const account = (id: string) => ({ id, email: id + '@example.test', name: 'Alex', business_name: 'Studio', password_hash: 'old', salt: 'old' })
const link = (text: string) => {
  const token = /#t=([a-f0-9]{64})/.exec(text)?.[1]
  assert.ok(token)
  return token
}
const denied = (responseCode: number) => Object.assign(new Error('test rejection'), { responseCode, command: 'DATA' })
async function protectedStorage(db: Db, tokens: string[]) {
  const stored = JSON.stringify(await db.all('SELECT * FROM email_tokens'))
  assert.ok(tokens.every(token => !stored.includes(token)))
  assert.doesNotMatch(stored, /#t=|https?:|test rejection/)
  assert.deepEqual(await db.all('SELECT * FROM system_mail_outbox'), [])
}
async function withMail(send: Transport, work: () => Promise<void>) {
  const previous = { ...process.env }
  process.env.SYSTEM_MAIL_SMTP_URL = 'smtp://mail.example.test'
  process.env.SYSTEM_MAIL_FROM = 'sender@example.test'
  setTransportForTests(send)
  try { await work() } finally {
    setTransportForTests(null)
    for (const key of ['SYSTEM_MAIL_SMTP_URL', 'SYSTEM_MAIL_FROM']) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

bothEngines('#2324 a rejected replacement does not invalidate a working verification or reset link', async ({ db }) => {
  const accepted: string[] = []
  let reject = false
  await withMail(async m => {
    if (reject) throw denied(451)
    accepted.push(link(m.text))
  }, async () => {
    await createPasswordUser(account('verify'), db)
    await createPasswordUser(account('reset'), db)
    await sendVerification(db, 'verify', NOW)
    await requestReset(db, 'reset@example.test', NOW)
    reject = true
    await sendVerification(db, 'verify', NOW + 90)
    await requestReset(db, 'reset@example.test', NOW + 90)
    assert.equal(await verifyEmail(db, accepted[0], NOW + 91), true)
    assert.equal(await resetPassword(db, accepted[1], next, NOW + 91), true)
    assert.equal(await verifyEmail(db, accepted[0], NOW + 92), false)
    assert.equal(await resetPassword(db, accepted[1], next, NOW + 92), false)
    await retryAccountMail(db, { now: NOW + 151 })
    await protectedStorage(db, accepted)
  })
})

bothEngines('#2324 signup commits the intent and account together, restart and concurrent workers claim once', async ({ db }) => {
  const accepted: string[] = []
  await withMail(async m => { accepted.push(link(m.text)) }, async () => {
    const fresh = { ...account('fresh'), requireConfirmation: true, confirmationId: 'signup-intent' }
    assert.equal(await createPasswordUser(fresh, db), 'created')
    await assert.rejects(createPasswordUser({ ...fresh, ...account('duplicate') }, db))
    assert.equal(await db.get('SELECT id FROM users WHERE id = ?', ['duplicate']), undefined, 'intent failure rolls back account')
    const row = await db.get<{ created_at: number }>('SELECT created_at FROM email_tokens WHERE id = ?', ['signup-intent'])
    assert.ok(row)
    const now = Number(row.created_at) + 301
    assert.deepEqual(await outboxReadiness(db, now), { ok: true, stored: 0, oldest_age_s: null,
      recovery: { stale: true, oldest_age_s: 301, pending: 1 } })
    await Promise.all([retryAccountMail(db, { now }), retryAccountMail(db, { now })])
    assert.equal(accepted.length, 1)
    await protectedStorage(db, accepted)
    assert.deepEqual(await outboxReadiness(db, now), { ok: true, stored: 0, oldest_age_s: null })
    assert.equal(await sendVerification(db, 'fresh', now + 5, 'automatic'), false)
    assert.equal(accepted.length, 1)
    assert.equal(await verifyEmail(db, accepted[0], now + 6), true)
    assert.equal(await verifyEmail(db, accepted[0], now + 6), false)
  })
})

bothEngines('#2324 two tenants retry only their own due account mail and can confirm only their own address', async ({ db }) => {
  const received: { to: string; token: string }[] = []
  await withMail(async mail => {
    if (received.length === 0 && mail.to === 'alpha@example.test') throw denied(451)
    received.push({ to: mail.to, token: link(mail.text) })
  }, async () => {
    for (const id of ['alpha', 'beta']) await createPasswordUser(account(id), db)
    assert.equal(await sendVerification(db, 'alpha', NOW), false)
    assert.ok(await queueAccountLink(db, 'beta', 'verify', { now: NOW + 1, ttl: 3600 }))
    const confirmed = async () => (await db.all<{ id: string }>('SELECT id FROM users WHERE email_verified_at IS NOT NULL ORDER BY id')).map(row => row.id)
    await retryAccountMail(db, { now: NOW + 59 })
    assert.deepEqual(received.map(m => m.to), ['beta@example.test'])
    assert.equal(await verifyEmail(db, received[0].token, NOW + 59), true)
    assert.deepEqual(await confirmed(), ['beta'])
    await retryAccountMail(db, { now: NOW + 60 })
    assert.deepEqual(received.map(m => m.to), ['beta@example.test', 'alpha@example.test'])
    assert.equal(await verifyEmail(db, received[1].token, NOW + 60), true)
    assert.deepEqual(await confirmed(), ['alpha', 'beta'])
    await protectedStorage(db, received.map(m => m.token))
  })
})

bothEngines('#2324 retryable refusal rotates the rejected bearer and supersedes the old link only on acceptance', async ({ db }) => {
  const attempts: string[] = []
  await withMail(async m => {
    attempts.push(link(m.text))
    if (attempts.length === 2) throw denied(451)
  }, async () => {
    await createPasswordUser(account('alex'), db)
    await requestReset(db, 'alex@example.test', NOW)
    await requestReset(db, 'alex@example.test', NOW + 1)
    await requestReset(db, 'alex@example.test', NOW + 2)
    assert.equal(await resetPassword(db, attempts[1], next, NOW + 3), false)
    await retryAccountMail(db, { now: NOW + 60 })
    assert.equal(attempts.length, 2)
    await Promise.all([retryAccountMail(db, { now: NOW + 61 }), retryAccountMail(db, { now: NOW + 61 })])
    assert.equal(attempts.length, 3)
    assert.equal(new Set(attempts).size, 3)
    await protectedStorage(db, attempts)
    assert.equal(await resetPassword(db, attempts[0], next, NOW + 62), false)
    assert.equal(await resetPassword(db, attempts[2], next, NOW + 62), true)
    assert.equal(await resetPassword(db, attempts[2], next, NOW + 63), false)
  })
})

bothEngines('#2324 permanent refusal, unknown handoff and lost lease after acceptance are never blindly retried', async ({ db }) => {
  const attempts: string[] = []
  await withMail(async m => {
    attempts.push(link(m.text))
    if (m.to.startsWith('permanent')) throw denied(550)
    if (m.to.startsWith('unknown')) throw Object.assign(new Error(m.text), { command: 'CONN', code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT' })
    if (m.to.startsWith('dropped')) throw Object.assign(new Error(m.text), { command: 'CONN', code: 'ECONNECTION' })
  }, async () => {
    for (const id of ['permanent', 'unknown', 'dropped', 'crash']) await createPasswordUser(account(id), db)
    assert.equal(await sendVerification(db, 'permanent', NOW), false)
    assert.equal(await sendVerification(db, 'unknown', NOW), false)
    assert.equal(await sendVerification(db, 'dropped', NOW), false)
    const id = await queueAccountLink(db, 'crash', 'verify', { now: NOW, ttl: 3600 })
    assert.ok(id)
    let locks = 0
    await assert.rejects(deliverAccountLink(db, id, { now: NOW, fence: function* () {
      if (++locks === 2) throw new Error('lease lost')
    } }), /lease lost/)
    await retryAccountMail(db, { now: NOW + 500 })
    for (const user of ['unknown', 'dropped', 'crash']) assert.equal(await sendVerification(db, user, NOW + 501, 'automatic'), false)
    assert.equal(attempts.length, 4)
    await protectedStorage(db, attempts)
    assert.equal(await verifyEmail(db, attempts[0], NOW + 502), false)
    assert.equal(await verifyEmail(db, attempts[1], NOW + 502), true)
    assert.equal(await verifyEmail(db, attempts[2], NOW + 502), true)
    assert.equal(await verifyEmail(db, attempts[3], NOW + 502), true)
  })
})

bothEngines('#2324 expiry, changed address, verified account and deletion stop dispatch', async ({ db }) => {
  let sends = 0
  await withMail(async () => { sends++ }, async () => {
    for (const id of ['expired', 'moved', 'verified', 'deleted']) {
      await createPasswordUser(account(id), db)
      assert.ok(await queueAccountLink(db, id, 'verify', { now: NOW, ttl: id === 'expired' ? 60 : 3600 }))
    }
    await db.run("UPDATE users SET email = 'new@example.test' WHERE id = 'moved'")
    await db.run("UPDATE users SET email_verified_at = ? WHERE id = 'verified'", [NOW + 1])
    await db.run("DELETE FROM users WHERE id = 'deleted'")
    await retryAccountMail(db, { now: NOW + 60 })
    assert.equal(sends, 0)
    assert.deepEqual(await db.all("SELECT id FROM email_tokens WHERE delivery_state = 'queued' AND used_at IS NULL"), [])
  })
})

bothEngines('#2324 backoff is bounded and SMTP downtime never falls through to plaintext outbox', async ({ db }) => {
  let attempts = 0
  await withMail(async () => { attempts++; throw Object.assign(new Error('offline'), { code: 'ECONNREFUSED' }) }, async () => {
    await createPasswordUser(account('offline'), db)
    await sendVerification(db, 'offline', NOW)
    delete process.env.SYSTEM_MAIL_SMTP_URL
    await retryAccountMail(db, { now: NOW + 60 })
    assert.equal(attempts, 1)
    process.env.SYSTEM_MAIL_SMTP_URL = 'smtp://mail.example.test'
    for (const [seconds, count] of [[60, 2], [239, 2], [240, 3], [839, 3], [840, 4], [3600, 4]]) {
      await retryAccountMail(db, { now: NOW + seconds })
      assert.equal(attempts, count)
    }
    await protectedStorage(db, [])
  })
})

bothEngines('#2324 an in-flight handoff is coalesced and supersession stays within the same account and purpose', async ({ db }) => {
  let started!: () => void, finish!: () => void
  const sending = new Promise<void>(resolve => { started = resolve })
  const release = new Promise<void>(resolve => { finish = resolve })
  const attempts: { to: string; token: string }[] = []
  await withMail(async mail => {
    attempts.push({ to: mail.to, token: link(mail.text) })
    if (attempts.length === 1) { started(); await release }
  }, async () => {
    for (const id of ['alpha', 'beta']) await createPasswordUser(account(id), db)
    const initial = sendVerification(db, 'alpha', NOW)
    try {
      await sending
      await Promise.all([
        sendVerification(db, 'alpha', NOW + 1),
        sendVerification(db, 'alpha', NOW + 1, 'automatic'),
        retryAccountMail(db, { now: NOW + 1 }),
      ])
      assert.equal(attempts.length, 1)
    } finally { finish() }
    assert.equal(await initial, true)
    await sendVerification(db, 'beta', NOW + 2)
    await requestReset(db, 'alpha@example.test', NOW + 3)
    await sendVerification(db, 'alpha', NOW + 4)
    assert.deepEqual(attempts.map(a => a.to), ['alpha@example.test', 'beta@example.test', 'alpha@example.test', 'alpha@example.test'])
    assert.equal(await verifyEmail(db, attempts[0].token, NOW + 5), false)
    assert.equal(await verifyEmail(db, attempts[1].token, NOW + 5), true)
    assert.equal(await verifyEmail(db, attempts[3].token, NOW + 5), true)
    assert.equal(await resetPassword(db, attempts[2].token, next, NOW + 5), true)
    const hashes = await db.all<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users ORDER BY id')
    assert.deepEqual(hashes.map(u => [u.id, u.password_hash]), [['alpha', 'changed'], ['beta', 'old']])
    await protectedStorage(db, attempts.map(a => a.token))
  })
})
