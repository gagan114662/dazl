-- #1910: a free search that ends with no lead saved is given back once per account, ever (lib/billing/trial-budget.ts).
-- The give-back is written on the reservation that gets it, when it settles; the index holds it to one per account.
ALTER TABLE trial_reservations ADD COLUMN given_back_at BIGINT;
CREATE UNIQUE INDEX trial_reservations_given_back ON trial_reservations (tenant_id) WHERE given_back_at IS NOT NULL;
