// Mail dazl itself sends to an account (verification and reset links), as opposed to outreach, which goes out
// through the tenant's own Gmail. Delivery is SMTP when SYSTEM_MAIL_SMTP_URL and SYSTEM_MAIL_FROM are both set.
// Otherwise nothing leaves the host: the message is kept in system_mail_outbox (operators read it on the host, and
// tests read it), and dropped after OUTBOX_RETAIN_S.
import { randomBytes } from 'node:crypto'
import type { Db, Tx, TxBody } from './db/client.ts'
import { SUPPORT_EMAIL } from './site.ts'

// SQLite: migrateAuth (lib/auth-db.ts); PG: 0023_email_ownership.sql.
export const OUTBOX_DDL = `
  CREATE TABLE IF NOT EXISTS system_mail_outbox (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS system_mail_outbox_created ON system_mail_outbox (created_at);
`
export const OUTBOX_RETAIN_S = 24 * 60 * 60
// `account` marks mail about the recipient's own account (links and notices): it goes from the account sender with
// a Reply-To, and carries an HTML part beside the text. Play alerts leave it unset and keep SYSTEM_MAIL_FROM.
export type SystemMail = { userId: string; to: string; subject: string; text: string; html?: string; account?: boolean }
export type Transport = (m: { from: string; to: string; subject: string; text: string; html?: string; replyTo?: string }) => Promise<void>

// ACCOUNT_MAIL_FROM when set; otherwise SYSTEM_MAIL_FROM with its local part replaced by `account`, so the display name
// and the domain that already passes SPF and DKIM stay the same. A value with no readable address is kept as is.
export function accountMailFrom(env: Record<string, string | undefined> = process.env): string | undefined {
  const own = env.ACCOUNT_MAIL_FROM?.trim()
  if (own) return own
  const configured = env.SYSTEM_MAIL_FROM?.trim()
  if (!configured) return undefined
  const system = systemMailSender(configured)
  const named = /^(.*)<\s*[^<>@\s]+@([^<>@\s]+)\s*>$/.exec(system)
  if (named) return `${named[1]}<account@${named[2]}>`
  const bare = /^[^<>@\s]+@([^<>@\s]+)$/.exec(system)
  return bare ? `account@${bare[1]}` : system
}

function envelope(m: SystemMail, systemFrom: string, env: Record<string, string | undefined>): Parameters<Transport>[0] {
  const base = { to: m.to, subject: m.subject, text: m.text }
  if (!m.account) return { from: systemFrom, ...base }
  return { from: accountMailFrom(env) ?? systemFrom, ...base, ...(m.html ? { html: m.html } : {}), replyTo: SUPPORT_EMAIL }
}

let override: Transport | null = null
// Tests replace the SMTP transport; the app never calls this.
export function setTransportForTests(t: Transport | null): void { override = t }

async function smtp(url: string, accountLink = false): Promise<Transport> {
  const nodemailer = await import('nodemailer')
  // Bound setup and inactivity on the worker's account-mail pass. A socket timeout after
  // the connection is established is ambiguous and must never cause an automatic retry.
  const tx = accountLink
    ? nodemailer.createTransport({ url, connectionTimeout: 10000, dnsTimeout: 8000, greetingTimeout: 10000, socketTimeout: 20000 })
    : nodemailer.createTransport(url)
  return async m => { await tx.sendMail(m) }
}

export const systemMailAvailable = (env: Record<string, string | undefined> = process.env): boolean => !!(env.SYSTEM_MAIL_SMTP_URL && env.SYSTEM_MAIL_FROM)

// Keep the configured mailbox address while giving account mail a human sender name. A configured
// display name is preserved; only a bare address gets the product name added.
export function systemMailSender(from: string): string {
  const value = from.trim()
  return /^[^@\s<>]+@[^@\s<>]+$/.test(value) ? `dazl <${value}>` : value
}

// A configured account-link delivery never falls back to the local outbox, even if the mail
// configuration disappears during a retry. Transport exceptions may contain the recipient or the link.
// Do not log or persist them. If the server may have accepted DATA, never resend automatically.
export async function deliverAccountMail(m: SystemMail): Promise<'accepted' | 'retry' | 'refused' | 'uncertain'> {
  const { SYSTEM_MAIL_SMTP_URL: url, SYSTEM_MAIL_FROM: from } = process.env
  if (!url || !from) return 'retry'
  try {
    await (override ?? await smtp(url, true))(envelope({ ...m, account: true }, systemMailSender(from), process.env))
    return 'accepted'
  } catch (error) {
    const { command, code, responseCode, timeoutType } = (error ?? {}) as { command?: string; code?: string; responseCode?: number; timeoutType?: string }
    if (command === 'QUIT') return 'uncertain'
    if (typeof responseCode === 'number' && responseCode >= 400 && responseCode < 600) return responseCode < 500 ? 'retry' : 'refused'
    if (code === 'ECONNREFUSED' || code === 'EDNS' || code === 'EAI_AGAIN' || code === 'ENOTFOUND') return 'retry'
    // Nodemailer also uses CONN for disconnects and SOCKET_TIMEOUT after DATA.
    if (command === 'CONN' && code === 'ETIMEDOUT' &&
      (timeoutType === 'CONNECT_TIMEOUT' || timeoutType === 'GREETING_TIMEOUT' || timeoutType === 'UPGRADE_TIMEOUT')) return 'retry'
    return 'uncertain'
  }
}

export async function sendSystemMail(db: Db, m: SystemMail, env: Record<string, string | undefined> = process.env): Promise<'sent' | 'outbox'> {
  const url = env.SYSTEM_MAIL_SMTP_URL, from = env.SYSTEM_MAIL_FROM
  if (url && from) {
    try { await (override ?? await smtp(url))(envelope(m, systemMailSender(from), env)) } catch (error) {
      // A provider error can quote the message, which holds a bearer link. Account mail drops its text and cause
      // here; the failure still propagates to the caller as before.
      if (!m.account) throw error
      const { code, responseCode } = (error ?? {}) as { code?: unknown; responseCode?: unknown }
      throw Object.assign(new Error('Account mail handoff failed'), {
        ...(typeof code === 'string' ? { code } : {}), ...(typeof responseCode === 'number' ? { responseCode } : {}) })
    }
    return 'sent'
  }
  await db.run('INSERT INTO system_mail_outbox (id, user_id, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [randomBytes(12).toString('hex'), m.userId, m.to, m.subject, m.text, Math.floor(Date.now() / 1000)])
  return 'outbox'
}

// #1089: how old a stored row may be before readiness calls the outbox stale. A row is stored only when
// SMTP is not configured (sendSystemMail above) — on a healthy deployment the table stays empty, so a row
// older than this means account mail is being written here instead of sent, or the reaper above is not
// running: the prod failure behind this issue (rows sat for weeks, each holding a live link). Five minutes
// is the triage's number: long enough that a just-stored row mid-incident is not yet an alarm.
export const OUTBOX_STALE_S = 5 * 60
export type OutboxCheck = (
  | { ok: true; stored: number; oldest_age_s: number | null }
  | { ok: false; reason: 'stale'; stored: number; oldest_age_s: number }
  | { ok: false; reason: 'error' }
) & { recovery?: { pending: number; oldest_age_s: number; stale: boolean } }

// Single-flight per store (Qodo on #1754): readiness races this read against a deadline and stops
// waiting, but a stalled query keeps its pool connection, so concurrent probes must not each start
// their own read. One in-flight read per Db, shared until it settles, then cleared.
const outboxFlights = new WeakMap<Db, Promise<OutboxCheck>>()

// What readiness reports about the stored outbox (lib/ops/health.ts, checks.outbox). Counts and the oldest
// row's age only — never a recipient, subject or body. Never throws: a store that cannot be read is itself
// the finding ('error'), and readiness must still answer.
export function outboxReadiness(db: Db, now: number = Math.floor(Date.now() / 1000)): Promise<OutboxCheck> {
  const existing = outboxFlights.get(db)
  if (existing) return existing
  const p = readOutbox(db, now)
  outboxFlights.set(db, p)
  void p.finally(() => { if (outboxFlights.get(db) === p) outboxFlights.delete(db) })
  return p
}

async function readOutbox(db: Db, now: number): Promise<OutboxCheck> {
  try {
    const row = await db.get<{ n: number | string; oldest: number | string | null; pending: number | string; earliest: number | string | null }>(
      `SELECT n, oldest, pending, earliest FROM
        (SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM system_mail_outbox) local_mail CROSS JOIN
        (SELECT COUNT(*) AS pending, MIN(created_at) AS earliest FROM email_tokens WHERE used_at IS NULL AND expires_at > ?
          AND delivery_state IN ('queued','sending','uncertain')) recovery_mail`, [now])
    // A single uncertain provider receipt deserves an alert but must not take the app out of service.
    // Keep the existing launch gate specific to messages written into the local outbox.
    const age = row?.earliest == null ? 0 : Math.max(0, now - Number(row.earliest))
    const details = row?.earliest == null ? {} : { recovery: { pending: Number(row.pending), oldest_age_s: age, stale: age > OUTBOX_STALE_S } }
    const stored = Number(row?.n ?? 0)
    if (!stored || row?.oldest == null) return { ok: true, stored: 0, oldest_age_s: null, ...details }
    const oldest_age_s = Math.max(0, now - Number(row.oldest))
    return oldest_age_s > OUTBOX_STALE_S
      ? { ok: false, reason: 'stale', stored, oldest_age_s, ...details }
      : { ok: true, stored, oldest_age_s, ...details }
  } catch { return { ok: false, reason: 'error' } }
}

// Run from the scheduled tick, fenced by its lease.
export async function reapOutbox(db: Db, o: { now?: number; fence?: (t: Tx) => TxBody<void> } = {}): Promise<number> {
  const cutoff = (o.now ?? Math.floor(Date.now() / 1000)) - OUTBOX_RETAIN_S
  return db.tx(function* (t) {
    if (o.fence) yield* o.fence(t)
    return (yield* t.run('DELETE FROM system_mail_outbox WHERE created_at <= ?', [cutoff])).changes
  })
}
