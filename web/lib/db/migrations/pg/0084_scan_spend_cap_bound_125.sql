-- One search may now be held to at most USD 125 (CAD 187.50 at the 1.50 CAD/USD floor); 0083 held the cap column to USD 12.5.
ALTER TABLE scan_jobs DROP CONSTRAINT IF EXISTS scan_jobs_spend_cap_usd_check;
ALTER TABLE scan_jobs ADD CONSTRAINT scan_jobs_spend_cap_usd_check CHECK (spend_cap_usd IS NULL OR (spend_cap_usd > 0 AND spend_cap_usd <= 125));
