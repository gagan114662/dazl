-- #365 (lib/crm/index.ts, SQLite twin in lib/connectors/store.ts): what the last push of each lead did, for the lead's
-- card: result is created, updated, already, failed or unknown; reason is the CRM's own reason for failed and unknown.
-- Both are NULL on claims written before this migration, which read as before (ok = created).
ALTER TABLE crm_push_claims ADD COLUMN result TEXT;
ALTER TABLE crm_push_claims ADD COLUMN reason TEXT;
