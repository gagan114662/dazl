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
