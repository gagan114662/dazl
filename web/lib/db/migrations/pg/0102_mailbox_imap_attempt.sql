-- mailbox_connections.imap_attempt: the number of the IMAP read attempt that started last on the connection. Two reads can
-- overlap and start in the same second; only the newest attempt writes imap_state (review of #2409, Refs #2122). NULL until
-- the first read. SQLite: migrateSmtpMailboxes (lib/email/smtp-store.ts).
ALTER TABLE mailbox_connections ADD COLUMN imap_attempt BIGINT;
