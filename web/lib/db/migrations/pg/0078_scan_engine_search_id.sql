-- GetFoolish/dazl-qa#24: scan_jobs.engine_search_id - the lead-engine search a scan started (lib/lead-engine/run.ts), saved by the
-- scan runner before its first poll so a retried or resumed scan polls that search and never starts a second one. NULL for every
-- scan the engine did not answer, which is every scan while LEAD_ENGINE_URL / LEAD_ENGINE_TOKEN are unset (the default), and for
-- every row that existed before this column. SQLite: addColumns (lib/scan/store.ts).
ALTER TABLE scan_jobs ADD COLUMN engine_search_id TEXT CHECK (engine_search_id IS NULL OR char_length(engine_search_id) <= 64);
