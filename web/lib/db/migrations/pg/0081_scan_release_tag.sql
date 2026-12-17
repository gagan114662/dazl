-- Several releases share one search queue (lib/ops/release-role.ts). run_on: the build a search is reserved for (a release that
-- is not the live one tags the searches it is asked for; NULL = an ordinary search, run by the live release). ran_on: the build
-- that actually ran the search, written when it is claimed. SQLite: addColumns (lib/scan/store.ts).
ALTER TABLE scan_jobs ADD COLUMN run_on TEXT CHECK (run_on IS NULL OR char_length(run_on) <= 40);
ALTER TABLE scan_jobs ADD COLUMN ran_on TEXT CHECK (ran_on IS NULL OR char_length(ran_on) <= 40);
