-- #1112: per-tenant pending queue heads, including trial eligibility for keyless tenants.
-- SQLite twin: migrateScan (lib/scan/store.ts).
CREATE INDEX scan_jobs_pending_user ON scan_jobs (user_id, created_at) WHERE status = 'pending';
CREATE INDEX scan_jobs_pending_trial ON scan_jobs (user_id, created_at) WHERE status = 'pending' AND funded_by = 'trial';
