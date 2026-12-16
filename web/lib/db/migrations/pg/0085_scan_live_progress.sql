-- A running search keeps what it has found and is checking before its first lead (9d2b0fb4: lib/scan/runner.ts writes it,
-- lib/scan/status-read-service.ts reads it). SQLite: addColumns (lib/scan/store.ts).
ALTER TABLE scan_jobs ADD COLUMN live_progress TEXT CHECK (live_progress IS NULL OR char_length(live_progress) <= 6000);
