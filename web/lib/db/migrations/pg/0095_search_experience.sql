-- #2326. All values are server seconds. No backfill for jobs admitted before instrumentation.
ALTER TABLE scan_jobs
  ADD COLUMN search_accepted_at BIGINT,
  ADD COLUMN search_claimed_at BIGINT,
  ADD COLUMN search_saved_at BIGINT,
  ADD COLUMN search_viewed_at BIGINT,
  ADD COLUMN search_shown_at BIGINT,
  ADD COLUMN search_ready_at BIGINT,
  ADD COLUMN search_left_at BIGINT;
CREATE INDEX scan_jobs_accepted ON scan_jobs (search_accepted_at) WHERE search_accepted_at IS NOT NULL;

CREATE OR REPLACE FUNCTION dazl_search_first_claim() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'running' AND NEW.search_accepted_at IS NOT NULL AND NEW.search_claimed_at IS NULL
      AND NEW.claimed_at >= NEW.search_accepted_at AND NEW.attempts > 0 THEN UPDATE scan_jobs SET search_claimed_at = NEW.claimed_at WHERE id = NEW.id; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS search_first_claim ON scan_jobs;
CREATE TRIGGER search_first_claim AFTER UPDATE OF status ON scan_jobs FOR EACH ROW EXECUTE FUNCTION dazl_search_first_claim();

CREATE OR REPLACE FUNCTION dazl_search_first_save() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE scan_jobs SET search_saved_at = NEW.created_at
      WHERE id = NEW.scan_job_id AND search_accepted_at IS NOT NULL AND search_saved_at IS NULL;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS search_first_save ON leads;
CREATE TRIGGER search_first_save AFTER INSERT ON leads FOR EACH ROW EXECUTE FUNCTION dazl_search_first_save();
