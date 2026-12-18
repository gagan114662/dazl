-- #2324 Keep the delivery intent and its token in one row. No message, link or plaintext token is queued.
-- Existing tokens are never dispatched by this worker.
ALTER TABLE email_tokens ADD COLUMN delivery_state TEXT;
ALTER TABLE email_tokens ADD COLUMN delivery_attempts BIGINT NOT NULL DEFAULT 0;
ALTER TABLE email_tokens ADD COLUMN delivery_due_at BIGINT;
CREATE INDEX email_tokens_pending ON email_tokens (delivery_due_at, id) WHERE delivery_state = 'queued' AND used_at IS NULL;
