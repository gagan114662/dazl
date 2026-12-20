-- inbound_messages.message_key: a hash of the message's Message-ID, the same through Gmail and over IMAP, so one message read
-- both ways is logged once and two messages sent in the same second are never taken for one (review of #2409, Refs #2122).
-- NULL for rows from before it and for mail without a Message-ID. SQLite: migrateReplies (lib/outreach/replies.ts).
ALTER TABLE inbound_messages ADD COLUMN message_key TEXT;
CREATE INDEX inbound_messages_key ON inbound_messages (tenant_id, message_key);
