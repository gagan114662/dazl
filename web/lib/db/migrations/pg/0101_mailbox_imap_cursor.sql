-- mailbox_connections: reading replies over IMAP for a mailbox connected with an app password (Refs #2122).
-- imap_uidvalidity + imap_last_uid: where the last read stopped (the mailbox's UIDVALIDITY and the last UID handled).
-- imap_state + imap_state_at: how the last attempt went ('ok' or the fixed reason it failed, shown in Settings) and when.
-- imap_read_at: when mail was last read in full. All NULL for a connection that only sends, and for every existing row.
-- SQLite: migrateSmtpMailboxes (lib/email/smtp-store.ts).
ALTER TABLE mailbox_connections ADD COLUMN imap_uidvalidity BIGINT;
ALTER TABLE mailbox_connections ADD COLUMN imap_last_uid BIGINT;
ALTER TABLE mailbox_connections ADD COLUMN imap_state_at BIGINT;
ALTER TABLE mailbox_connections ADD COLUMN imap_read_at BIGINT;
ALTER TABLE mailbox_connections ADD COLUMN imap_state TEXT;

-- outreach_messages.sent_from: the address the email went out from, written when a send is claimed. A reply or a stop
-- request goes to that mailbox, so the send gate asks whether that one is read (lib/outreach/sent-from.ts). Existing sends
-- are filled in only where the connection on record was already there when they went out; NULL = not known.
-- SQLite: migrateOutreach (lib/outreach/store.ts).
ALTER TABLE outreach_messages ADD COLUMN sent_from TEXT;
UPDATE outreach_messages AS m SET sent_from = g.email FROM gmail_accounts AS g
  WHERE g.tenant_id = m.tenant_id AND m.gmail_id IS NOT NULL AND g.connected_at <= m.sent_at;
UPDATE outreach_messages AS m SET sent_from = c.smtp_username FROM mailbox_connections AS c
  WHERE c.tenant_id = m.tenant_id AND c.provider = 'smtp' AND m.smtp_message_id IS NOT NULL AND EXTRACT(EPOCH FROM c.updated_at::timestamptz) <= m.sent_at;
