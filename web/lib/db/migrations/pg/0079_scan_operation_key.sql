-- GetFoolish/dazl-qa#43: scan_jobs.operation_key / operation_hash - the key a start request named itself with (the
-- Idempotency-Key header or operation_key in the body of POST /api/scan, lib/scan/operation-key.ts) and a hash of what it
-- asked for, written in the transaction that creates the job. A repeated start with the same key from the same workspace
-- within a day returns this job instead of starting another. NULL for every start without a key and for every row that
-- existed before these columns. One job per (workspace, key). SQLite: addColumns (lib/scan/store.ts).
ALTER TABLE scan_jobs ADD COLUMN operation_key TEXT CHECK (operation_key IS NULL OR char_length(operation_key) BETWEEN 8 AND 128);
ALTER TABLE scan_jobs ADD COLUMN operation_hash TEXT CHECK (operation_hash IS NULL OR char_length(operation_hash) = 64);
CREATE UNIQUE INDEX scan_jobs_operation_key ON scan_jobs (user_id, operation_key) WHERE operation_key IS NOT NULL;
