import type Database from 'better-sqlite3'
import { migrateLifecycle } from './lifecycle.ts'
import { migrateOnboardingPolicy } from './onboarding-policy.ts'
import { migrateInsertionOrder } from '../db/insertion-order.ts'
import { migrateAttribution } from './attribution.ts'

export const norm = (email: string) => email.trim().toLowerCase()

// Current read-consent text version (defined here so the send-side freshness gate can check read authority without
// importing replies.ts - replies.ts -> autopilot.ts -> service.ts would cycle). Re-exported from replies.ts.
import { READ_CONSENT_VERSION } from './read-consent.ts'
import { unreadSend } from './sent-from.ts'
import { IMAP_SIGN_IN, OWN_MAILBOX } from '../email/smtp-store.ts'
export { READ_CONSENT_VERSION }

// #413: a send must never rely on stale safety state, scoped per recipient: safety state about a recipient exists
// only once this tenant has SENT to them (a reply or opt-out presupposes a thread). A first contact to a
// never-contacted address is exempt from reply freshness - but never from suppression: global, tenant and imported
// opt-outs are checked separately at every send boundary and bind regardless of history.
// With read authority (replyReadAuthority below: current consent + a mailbox being read, through Gmail or over IMAP), opt-outs and replies arrive only through
// reply_sync: no success inside the window leaves an unseen opt-out possible - hold until sync recovers. WITHOUT
// read authority (revoked or never granted) freshness can never recover for a recipient already contacted: their
// thread-bound sends hold until consent is restored, because an opt-out after the last sync stays invisible forever.
// Stores without scheduler_progress (pre-freshness-tracking) have nothing to consult.
// The window is the single source for REPLY_SYNC_STALE_S in lib/ops/scheduler-runs.ts (ops re-exports this value;
// importing ops back from here would cycle).
export const REPLY_SAFETY_STALE_S = 2 * 60 * 60
// How long the Inbox notice about a message the reader passed over stays up. It is a display age only: whether follow-ups
// wait is decided by mailbox.ts unreadMessageHold.
export const UNREADABLE_MESSAGE_HOLD_S = 7 * 86400
// Read authority, one rule for every way replies are read: the current read consent is recorded AND a mailbox is being
// read - an active read-granted Gmail connection, or a mailbox connected with an app password whose incoming server is
// saved and whose last read did not fail (Refs #2122; lib/email/imap-monitor.ts writes that state on every pass). Used
// by the send-side freshness gate below and by sequence approval and resume, so IMAP reading stands exactly where Gmail
// reading does. A store without the tables or columns has no authority.
export function replyReadAuthority(db: Database.Database, tenantId: string): boolean {
  const read = mailboxesRead(db, tenantId)
  return !!(read.gmail || read.imap)
}
// The addresses being read under that rule (lower case), and when the IMAP one was last read in full.
export function mailboxesRead(db: Database.Database, tenantId: string): { gmail: string | null; imap: string | null; imapReadAt: number | null } {
  let gmail: string | null = null
  try {
    const g = db.prepare("SELECT g.email FROM mail_read_consent c JOIN gmail_accounts g ON g.tenant_id = c.tenant_id WHERE c.tenant_id = ? AND c.version = ? AND g.read_granted = 1 AND g.status = 'active' LIMIT 1").get(tenantId, READ_CONSENT_VERSION) as { email: string } | undefined
    gmail = g ? norm(g.email) : null
  } catch { /* no Gmail reading in this store */ }
  try {
    const m = db.prepare(`SELECT m.imap_username AS email, m.imap_read_at AS read_at FROM mail_read_consent c JOIN mailbox_connections m ON m.tenant_id = c.tenant_id
      WHERE c.tenant_id = ? AND c.version = ? AND ${OWN_MAILBOX} AND m.imap_host IS NOT NULL AND ${IMAP_SIGN_IN}
        AND (m.imap_state IS NULL OR m.imap_state = 'ok') LIMIT 1`).get(tenantId, READ_CONSENT_VERSION) as { email: string | null; read_at: number | null } | undefined
    if (m?.email) return { gmail, imap: norm(m.email), imapReadAt: m.read_at === null ? null : Number(m.read_at) }
  } catch { /* no IMAP reading in this store */ }
  return { gmail, imap: null, imapReadAt: null }
}
export function replySafetyStale(db: Database.Database, tenantId: string, toEmail: string, now = Math.floor(Date.now() / 1000), excludeId?: string): boolean {
  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
  if (!has('scheduler_progress') || !has('mail_read_consent') || !has('gmail_accounts') || !has('outreach_messages')) return false
  // History with the recipient is what makes safety state exist at all; the caller's OWN in-flight claim
  // (status 'sending' mid-send) is not history - without the exclusion every first contact would refuse itself
  // at the post-claim recheck whenever ingest is behind (the staging restart scenario caught exactly this).
  const prior = db.prepare("SELECT 1 FROM outreach_messages WHERE tenant_id = ? AND to_email = ? AND status IN ('sent','sending','uncertain') AND id <> COALESCE(?, '') LIMIT 1").get(tenantId, norm(toEmail), excludeId ?? null)
  if (!prior) return false // no history with this recipient: no reply-derived safety state to be stale
  const read = mailboxesRead(db, tenantId)
  if (!read.gmail && !read.imap) return true // contacted before, and no reply ingest can ever recover freshness for them
  // Every mailbox that wrote to them has to be one that is read (sent-from.ts): their stop request goes to that mailbox
  // and no other. An IMAP mailbox counts only once it was itself read in full inside the window, whatever else was.
  const imapFresh = read.imapReadAt !== null && now - read.imapReadAt <= REPLY_SAFETY_STALE_S
  const unread = unreadSend({ gmail: read.gmail, imap: imapFresh ? read.imap : null })
  if (db.prepare(`SELECT 1 FROM outreach_messages WHERE tenant_id = ? AND to_email = ? AND status IN ('sent','sending','uncertain') AND id <> COALESCE(?, '') AND ${unread.sql} LIMIT 1`)
    .get(tenantId, norm(toEmail), excludeId ?? null, ...unread.params)) return true
  const row = db.prepare("SELECT last_success_at FROM scheduler_progress WHERE tenant_id = ? AND kind = 'reply_sync'").get(tenantId) as { last_success_at: number | null } | undefined
  return !row?.last_success_at || now - Number(row.last_success_at) > REPLY_SAFETY_STALE_S
}

export function migrateOutreach(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gmail_accounts (
      tenant_id    TEXT PRIMARY KEY,
      email        TEXT NOT NULL,
      refresh_ct   TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','needs_reconnect')),
      connected_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );
    CREATE TABLE IF NOT EXISTS oauth_states (
      state_hash TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      verifier   TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS outreach_settings (
      tenant_id      TEXT PRIMARY KEY,
      sender_name    TEXT NOT NULL CHECK (length(sender_name) BETWEEN 1 AND 100),
      postal_address TEXT NOT NULL CHECK (length(postal_address) BETWEEN 10 AND 300)
    );
    CREATE TABLE IF NOT EXISTS outreach_llm_usage (
      id            INTEGER PRIMARY KEY,
      tenant_id     TEXT NOT NULL,
      message_id    TEXT,
      purpose       TEXT NOT NULL,
      vendor        TEXT,
      requested_model TEXT,
      model         TEXT,
      request_id    TEXT,
      outcome       TEXT NOT NULL,
      input_tokens  INTEGER,
      output_tokens INTEGER,
      cache_read_input_tokens INTEGER,
      cache_creation_input_tokens INTEGER,
      created_at    INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );
    CREATE TABLE IF NOT EXISTS suppressions (
      tenant_id  TEXT NOT NULL,
      email      TEXT NOT NULL,
      reason     TEXT NOT NULL CHECK (reason IN ('unsubscribe','manual','bounce')),
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      PRIMARY KEY (tenant_id, email)
    );
    -- One message per lead. Lifecycle: draft -> approved -> sending -> sent.
    -- 'sending' that never finished becomes 'uncertain' (never auto-resent).
    CREATE TABLE IF NOT EXISTS outreach_messages (
      id             TEXT PRIMARY KEY,
      tenant_id      TEXT NOT NULL,
      lead_id        TEXT NOT NULL,
      to_email       TEXT NOT NULL,
      subject        TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 150),
      body           TEXT NOT NULL CHECK (length(body) BETWEEN 20 AND 3000),
      status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','sending','sent','skipped','uncertain')),
      approved_hash  TEXT,
      attempts       INTEGER NOT NULL DEFAULT 0,
      claimed_at     INTEGER,
      hold_reason    TEXT,
      hold_until     INTEGER,
      hold_policy    TEXT,
      offer_hash     TEXT,
      sent_at        INTEGER,
      gmail_id       TEXT,
      error          TEXT CHECK (error IS NULL OR length(error) <= 200),
      created_at     INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      UNIQUE (tenant_id, lead_id)
    );
    CREATE INDEX IF NOT EXISTS outreach_tenant ON outreach_messages (tenant_id, status);
    -- A sent message can never go back to a sendable state.
    CREATE TRIGGER IF NOT EXISTS outreach_sent_is_final
    BEFORE UPDATE OF status ON outreach_messages
    WHEN OLD.status IN ('sent','skipped') AND NEW.status <> OLD.status
    BEGIN SELECT RAISE(ABORT, 'final outreach status'); END;
  `)
  const addCol = (t: string, c: string, def: string) => { try { db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${def}`) } catch { /* exists */ } }
  addCol('oauth_states', 'read_scope', 'INTEGER NOT NULL DEFAULT 0')
  addCol('gmail_accounts', 'read_granted', 'INTEGER NOT NULL DEFAULT 0')
  addCol('outreach_messages', 'thread_id', 'TEXT')
  addCol('outreach_messages', 'test', 'INTEGER NOT NULL DEFAULT 0') // 1 = addressed to a tenant-allowlisted test inbox
  db.exec('CREATE INDEX IF NOT EXISTS outreach_messages_tenant_sent ON outreach_messages (tenant_id, sent_at)') // #1040 Home's 30-day results
  db.exec('CREATE INDEX IF NOT EXISTS suppressions_email ON suppressions (email)') // an unsubscribe blocks every workspace (lib/outreach/opt-out-scope.ts)
  addCol('outreach_messages', 'hold_reason', 'TEXT') // why a first-touch draft is held; NULL = never held by the scheduler (legacy/manual)
  addCol('outreach_messages', 'hold_until', 'INTEGER') // earliest retry time (unix seconds); NULL = no scheduler retry
  addCol('outreach_messages', 'reply_checked_at', 'INTEGER') // #355: last time syncReplies read this thread without error (unix seconds); NULL = never
  addCol('outreach_messages', 'hold_policy', 'TEXT') // consent version the hold was recorded under; drain never acts on another version
  migrateLifecycle(db) // #417: conversion events stop queued acquisition work
  migrateOnboardingPolicy(db) // #417: the opted-in onboarding/customer-success policy gate for anything after conversion
  addCol('outreach_messages', 'words_rev', 'INTEGER NOT NULL DEFAULT 0') // bumped by every writer of subject/body (edit, polish, sequence rewrite): content-version binding across awaits (#929)
  // Every writer of a draft's words must bump words_rev (the content version polish and autopilot bind across awaits, #929): a
  // write that changes subject or body without moving the revision is refused by the database, in SQLite and Postgres alike.
  db.exec(`CREATE TRIGGER IF NOT EXISTS outreach_words_need_rev
    BEFORE UPDATE OF subject, body ON outreach_messages
    WHEN (NEW.subject IS NOT OLD.subject OR NEW.body IS NOT OLD.body) AND NEW.words_rev = OLD.words_rev
    BEGIN SELECT RAISE(ABORT, 'words_rev not bumped'); END;`)
  addCol('outreach_messages', 'offer_hash', 'TEXT') // hash of the offer inputs the draft's words were created under
  addCol('outreach_settings', 'booking_url', 'TEXT')
  addCol('outreach_messages', 'smtp_message_id', 'TEXT') // #2122: the Message-ID of a send that went out over the tenant's own SMTP mailbox; NULL for Gmail sends (gmail_id) and unsent rows
  // Copy-out (Refs #2198): with no mailbox connected the person sends an approved email from their own email app and says so.
  // sent_manually_at: when they recorded that first email as sent (status 'sent'; gmail_id and smtp_message_id stay NULL, so
  // reply sync never reads it). followup_sent_manually_at: when they recorded its one follow-up as sent the same way.
  addCol('outreach_messages', 'sent_manually_at', 'INTEGER')
  addCol('outreach_messages', 'followup_sent_manually_at', 'INTEGER')
  // Contact depth: whatsapp_to is the number (E.164) an approved email went to when the person sent it themselves on
  // WhatsApp's click-to-chat instead of by email; NULL for every other send. phone_suppressions holds opt-outs by phone,
  // under the same scope rule as suppressions (lib/outreach/opt-out-scope.ts): 'unsubscribe' blocks every workspace,
  // 'manual' stays with the workspace that recorded it. Numbers are stored as digits only (E.164 without the +).
  addCol('outreach_messages', 'whatsapp_to', 'TEXT')
  // sent_from: the address the email went out from, written when a send is claimed (Refs #2122, sent-from.ts). Existing sends are
  // filled in once, only where the connection on record is certainly the one that sent them; NULL = not known (PG migration 0101).
  if (!(db.pragma('table_info(outreach_messages)') as { name: string }[]).some(c => c.name === 'sent_from')) {
    addCol('outreach_messages', 'sent_from', 'TEXT')
    db.exec(`UPDATE outreach_messages SET sent_from = (SELECT g.email FROM gmail_accounts g WHERE g.tenant_id = outreach_messages.tenant_id AND g.connected_at <= outreach_messages.sent_at) WHERE gmail_id IS NOT NULL`)
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mailbox_connections'").get()) db.exec(`UPDATE outreach_messages SET sent_from = (SELECT m.smtp_username FROM mailbox_connections m
      WHERE m.tenant_id = outreach_messages.tenant_id AND m.provider = 'smtp' AND CAST(strftime('%s', m.updated_at) AS INTEGER) <= outreach_messages.sent_at) WHERE smtp_message_id IS NOT NULL`)
  }
  db.exec(`CREATE TABLE IF NOT EXISTS phone_suppressions (
    tenant_id  TEXT NOT NULL,
    phone      TEXT NOT NULL CHECK (length(phone) BETWEEN 8 AND 15),
    reason     TEXT NOT NULL CHECK (reason IN ('unsubscribe','manual')),
    created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
    PRIMARY KEY (tenant_id, phone)
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS phone_suppressions_phone ON phone_suppressions (phone)')
  // Idempotent upgrades for usage tables created before these columns existed.
  // Column presence is checked against the live schema; a genuinely failing
  // ALTER throws here at startup instead of being hidden by a broad catch.
  {
    const have = new Set((db.prepare('PRAGMA table_info(outreach_llm_usage)').all() as { name: string }[]).map(c => c.name))
    if (!have.has('requested_model')) db.exec('ALTER TABLE outreach_llm_usage ADD COLUMN requested_model TEXT')
    if (!have.has('cache_read_input_tokens')) db.exec('ALTER TABLE outreach_llm_usage ADD COLUMN cache_read_input_tokens INTEGER')
    if (!have.has('cache_creation_input_tokens')) db.exec('ALTER TABLE outreach_llm_usage ADD COLUMN cache_creation_input_tokens INTEGER')
  }
  migrateAttribution(db)
  migrateInsertionOrder(db, ['outreach_messages']) // insert_seq (lib/db/insertion-order.ts)
}
