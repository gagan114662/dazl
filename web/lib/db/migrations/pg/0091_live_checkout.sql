-- Only reveal a hosted session after recording its ID under the workspace's claim.
ALTER TABLE tenant_plans ADD COLUMN checkout_key TEXT;
ALTER TABLE tenant_plans ADD COLUMN checkout_started_at BIGINT;
ALTER TABLE tenant_plans ADD COLUMN checkout_session_id TEXT;
-- Preserve updates that beat their signed checkout without binding a customer.
ALTER TABLE stripe_events ADD COLUMN pending_subscription TEXT;
ALTER TABLE stripe_events ADD COLUMN pending_status TEXT;
ALTER TABLE stripe_events ADD COLUMN pending_at BIGINT;
CREATE INDEX stripe_pending ON stripe_events (pending_subscription, pending_at) WHERE pending_subscription IS NOT NULL;
