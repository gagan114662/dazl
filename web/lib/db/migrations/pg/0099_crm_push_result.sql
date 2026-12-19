-- #365 (lib/crm/index.ts, SQLite twin in lib/connectors/store.ts): what the last push of each lead did, for the lead's
-- card: result is created, updated, already, failed or unknown; reason is the CRM's own reason for failed and unknown.
-- created_id is the CRM record id this workspace's own push created, written once when the create is confirmed: the
-- only record a later push may write to. All three are NULL on claims written before this migration, which read as
-- before (ok = created) and are never written to in the CRM.
ALTER TABLE crm_push_claims ADD COLUMN result TEXT;
ALTER TABLE crm_push_claims ADD COLUMN reason TEXT;
ALTER TABLE crm_push_claims ADD COLUMN created_id TEXT;
