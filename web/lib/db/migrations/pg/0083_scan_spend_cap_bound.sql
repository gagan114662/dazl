-- One search may now spend up to USD 12.50 (CAD 18.75 at the 1.50 CAD/USD floor); 0048 held the cap column to USD 3.3334.
ALTER TABLE scan_jobs DROP CONSTRAINT IF EXISTS scan_jobs_spend_cap_usd_check;
ALTER TABLE scan_jobs ADD CONSTRAINT scan_jobs_spend_cap_usd_check CHECK (spend_cap_usd IS NULL OR (spend_cap_usd > 0 AND spend_cap_usd <= 12.5));
