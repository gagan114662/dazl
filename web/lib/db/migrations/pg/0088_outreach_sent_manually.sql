-- Copy-out (Refs #2198): a workspace with no connected mailbox can send an approved email from its own email app and record
-- it here. outreach_messages.sent_manually_at: when the person recorded the first email as sent by them (its status is then
-- 'sent'; gmail_id and smtp_message_id stay NULL). outreach_messages.followup_sent_manually_at: when they recorded its one
-- follow-up as sent the same way. NULL for everything else; rows that existed before these columns read NULL, unchanged.
-- SQLite: migrateOutreach (lib/outreach/store.ts).
ALTER TABLE outreach_messages ADD COLUMN sent_manually_at BIGINT;
ALTER TABLE outreach_messages ADD COLUMN followup_sent_manually_at BIGINT;
