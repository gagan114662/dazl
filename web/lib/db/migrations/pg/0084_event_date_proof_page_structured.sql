-- #2004 added a third way a lead's event day is established: page_structured (the proof page's own typed markup states the day).
-- 0025 allowed only page_bound and ats_structured, so a lead dated that way could not be stored. The dated reason of a lead
-- (lib/search/dated-reason.ts) is stored with page_bound or page_structured.
ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_event_date_proof_check;
ALTER TABLE leads ADD CONSTRAINT leads_event_date_proof_check CHECK (event_date_proof IS NULL OR event_date_proof IN ('page_bound','ats_structured','page_structured'));
