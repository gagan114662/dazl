-- outreach_messages.smtp_message_id: the Message-ID header of a first email that went out over the workspace's own mailbox
-- (SMTP with an app password, Refs #2122), so a later message can name it in In-Reply-To and References. NULL for a Gmail
-- send (its id is in gmail_id) and for anything not sent; rows that existed before this column read NULL, unchanged.
-- SQLite: migrateOutreach (lib/outreach/store.ts).
ALTER TABLE outreach_messages ADD COLUMN smtp_message_id TEXT;
