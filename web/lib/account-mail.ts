// Verification and reset links sent by configured SMTP (#2324). The durable job is the token row.
// Queueing commits before dispatch. A fresh bearer is generated only when claiming an attempt and only
// its hash reaches the database. A crash after claim is ambiguous and never causes an automatic resend.
import { createHash, randomBytes } from 'node:crypto'
import type { Db, Tx, TxBody } from './db/client.ts'
import { deliverAccountMail, systemMailAvailable, type SystemMail } from './system-mail.ts'
import { captureError } from './ops/errors.ts'

type Purpose = 'verify' | 'reset'
export const VERIFY_TTL_S = 24 * 60 * 60
type Clock = { now?: number; fence?: (t: Tx) => TxBody<void> }
type Intent = { id: string; user_id: string; purpose: Purpose; email: string; expires_at: number; delivery_attempts: number }
const seconds = (options: Clock) => options.now ?? Math.floor(Date.now() / 1000)
const backoff = [60, 180, 600]
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

const escapeHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Account mail: the text part is exactly `text`. The HTML part is the dazl name, one sentence (`summary`, which keeps
// the warnings the text carries), one button and the same URL written out. Remote content, images and tracking are
// left out on purpose, so the message stays short and loads nothing.
export type AccountAction = { summary: string; label: string; url: string }
export function accountMail(userId: string, to: string, subject: string, text: string, action: AccountAction): SystemMail {
  const small = 'margin:0 0 16px;font-size:13px;line-height:1.5;color:#555555'
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#ffffff;font-family:Arial,Helvetica,sans-serif">` +
    `<div style="max-width:480px"><p style="margin:0 0 20px;font-size:20px;font-weight:bold;color:#1a1a1a">dazl</p>` +
    `<p style="margin:0 0 16px;font-size:15px;line-height:1.5;color:#1a1a1a">${escapeHtml(action.summary)}</p>` +
    `<p style="margin:0 0 16px"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:10px 20px;background:#1a1a1a;color:#ffffff;text-decoration:none;border-radius:6px;font-size:15px">${escapeHtml(action.label)}</a></p>` +
    `<p style="${small}">Or copy this link into your browser:<br>${escapeHtml(action.url)}</p></div></body></html>`
  return { userId, to, subject, text, html, account: true }
}

export function accountLinkMail(userId: string, purpose: Purpose, to: string, token: string): SystemMail {
  const base = process.env.PUBLIC_BASE_URL || 'https://dazl.ai'
  const url = `${base}/${purpose === 'verify' ? 'verify' : 'reset'}#t=${token}`
  return purpose === 'verify'
    ? accountMail(userId, to, 'Confirm your email for dazl',
      `Confirm this is your email address for dazl:\n\n${url}\n\nThe link works once, for up to 24 hours. If you did not create a dazl account, ignore this email.`,
      { summary: 'Confirm this is your email address for dazl with the link below, which works once for up to 24 hours; if you did not create a dazl account, ignore this email.', label: 'Confirm email', url })
    : accountMail(userId, to, 'Reset your dazl password',
      `Someone asked to reset the password of your dazl account. To choose a new one:\n\n${url}\n\nThe link works once, for up to 30 minutes, and signs your account out everywhere. If it was not you, ignore this email.`,
      { summary: 'Someone asked to reset the password of your dazl account, so use the link below, which works once for up to 30 minutes and signs your account out everywhere; if it was not you, ignore this email.', label: 'Reset password', url })
}

// Used inside account creation too. The placeholder is unrelated to any future bearer.
export function* insertAccountLink(t: Tx, id: string, userId: string, purpose: Purpose, email: string, now: number, ttl: number): TxBody<void> {
  yield* t.run(`INSERT INTO email_tokens (id, user_id, purpose, email, token_hash, created_at, expires_at, delivery_state, delivery_due_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`, [id, userId, purpose, email, digest(randomBytes(32).toString('hex')), now, now + ttl, now])
}

// Lock order is the same as link redemption. An old address or a newly linked Google account can
// invalidate a queued job. The worker checks this again after the initial transaction has committed.
function* recipient(t: Tx, userId: string, purpose: Purpose): TxBody<string | null> {
  yield* t.run('UPDATE users SET email = email WHERE id = ?', [userId])
  const user = yield* t.get<{ email: string; verified: number | null; google: number | null }>(
    `SELECT u.email, u.email_verified_at AS verified,
      (SELECT 1 FROM oauth_identities o WHERE o.user_id = u.id AND o.provider = 'google') AS google
     FROM users u WHERE u.id = ?`, [userId])
  if (!user || (purpose === 'verify' ? user.verified !== null : user.google)) return null
  return user.email
}

export async function queueAccountLink(db: Db, userId: string, purpose: Purpose, options: {
  now: number; ttl: number; email?: string; automatic?: boolean
}): Promise<string | null> {
  const { now, ttl } = options
  return db.tx(function* (t) {
    const email = yield* recipient(t, userId, purpose)
    if (!email || (options.email !== undefined && options.email !== email)) return null
    const current = yield* t.all<{ delivery_state: string | null; delivery_due_at: number | null }>(
      'SELECT delivery_state, delivery_due_at FROM email_tokens WHERE user_id = ? AND purpose = ? AND email = ? AND used_at IS NULL AND expires_at > ?',
      [userId, purpose, email, now])
    // Sign-in must not replace a link that may already be in the user's inbox. Explicit requests
    // may replace one, but never race an active handoff or bypass a temporary refusal's backoff.
    if (current.some(row => options.automatic || row.delivery_state === 'queued' ||
      (row.delivery_state === 'sending' && Number(row.delivery_due_at) > now))) return null
    // A handoff older than five minutes might have completed before a crash. Only an explicit request
    // can move past it. Its old worker can no longer settle over the newer request.
    yield* t.run(`UPDATE email_tokens SET delivery_state = 'uncertain', delivery_due_at = NULL
      WHERE user_id = ? AND purpose = ? AND delivery_state = 'sending' AND delivery_due_at <= ? AND used_at IS NULL`,
      [userId, purpose, now])
    const id = randomBytes(12).toString('hex')
    yield* insertAccountLink(t, id, userId, purpose, email, now, ttl)
    return id
  })
}

export async function deliverAccountLink(db: Db, id: string, options: Clock = {}): Promise<boolean> {
  if (!systemMailAvailable()) return false
  const claimed = await db.tx(function* (t) {
    if (options.fence) yield* options.fence(t)
    const row = yield* t.get<Intent>(`SELECT id, user_id, purpose, email, expires_at, delivery_attempts FROM email_tokens
      WHERE id = ? AND purpose IN ('verify','reset') AND delivery_state = 'queued' AND used_at IS NULL AND delivery_due_at <= ?`, [id, seconds(options)])
    if (!row) return null
    const to = yield* recipient(t, row.user_id, row.purpose)
    const now = seconds(options)
    if (to !== row.email || Number(row.expires_at) <= now) {
      yield* t.run("UPDATE email_tokens SET used_at = ?, delivery_state = 'cancelled', delivery_due_at = NULL WHERE id = ? AND delivery_state = 'queued' AND used_at IS NULL", [now, id])
      return null
    }
    const token = randomBytes(32).toString('hex')
    const claimed = yield* t.run(`UPDATE email_tokens SET delivery_state = 'sending', delivery_attempts = delivery_attempts + 1,
      token_hash = ?, delivery_due_at = ? WHERE id = ? AND used_at IS NULL AND delivery_state = 'queued' AND delivery_due_at <= ?`,
      [digest(token), now + 300, id, now])
    return claimed.changes === 1 ? { row, token } : null
  })
  if (!claimed) return false
  const { row, token } = claimed
  const result = await deliverAccountMail(accountLinkMail(row.user_id, row.purpose, row.email, token))
  if (result !== 'accepted') {
    // The transport error itself can contain the message and credentials. Report a fixed classification.
    // Use the same operation on immediate delivery and on recovery. The source
    // distinguishes them. Purpose is restricted by the claim to verify or reset.
    const where = `account-mail:${row.purpose}`
    captureError(new Error(`Account link handoff: ${result}`), options.fence
      ? { source: 'worker', where }
      : { source: 'route', where, method: 'POST' })
  }

  await db.tx(function* (t) {
    if (options.fence) yield* options.fence(t)
    yield* t.run('UPDATE users SET email = email WHERE id = ?', [row.user_id])
    const now = seconds(options)
    const delay = backoff[Number(row.delivery_attempts)]
    const retry = result === 'retry' && delay !== undefined && now + delay < Number(row.expires_at)
    const state = result === 'accepted' ? 'sent' : result === 'uncertain' ? 'uncertain' : retry ? 'queued' : 'failed'
    // A definitive rejection invalidates only this attempt, never a working link from a previous request.
    const hash = result === 'accepted' || result === 'uncertain' ? digest(token) : digest(randomBytes(32).toString('hex'))
    const updated = yield* t.run(`UPDATE email_tokens SET delivery_state = ?, delivery_due_at = ?, token_hash = ?, used_at = ?
      WHERE id = ? AND token_hash = ? AND delivery_state = 'sending' AND used_at IS NULL`,
      [state, retry ? now + delay : null, hash, state === 'failed' ? now : null, id, digest(token)])
    if (updated.changes === 1 && result === 'accepted') {
      // Never invalidate a newer in-flight request if this provider response took several minutes.
      yield* t.run(`UPDATE email_tokens SET used_at = ? WHERE user_id = ? AND purpose = ? AND id <> ? AND used_at IS NULL
        AND (delivery_state IS NULL OR delivery_state IN ('sent','uncertain'))`, [now, row.user_id, row.purpose, id])
    }
  })
  return result === 'accepted'
}

export async function retryAccountMail(db: Db, options: Clock = {}): Promise<void> {
  if (!systemMailAvailable()) return
  const rows = await db.all<{ id: string }>(`SELECT id FROM email_tokens
    WHERE delivery_state = 'queued' AND purpose IN ('verify','reset') AND used_at IS NULL AND delivery_due_at <= ? ORDER BY delivery_due_at, id LIMIT 5`, [seconds(options)])
  for (const row of rows) await deliverAccountLink(db, row.id, options)
}
