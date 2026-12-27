-- Legacy CRM claims retain their stored status and contact IDs. A null account must be re-confirmed before a write.
ALTER TABLE crm_push_claims ADD COLUMN account_id TEXT;
ALTER TABLE crm_push_claims ADD COLUMN evidence_state TEXT;
