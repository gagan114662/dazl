-- SQLite: migrateCompanyDeals (lib/scan/company-deal.ts).
CREATE TABLE company_deals (
    tenant_id TEXT NOT NULL,
    company_domain TEXT NOT NULL,
    amount TEXT NOT NULL,
    currency TEXT NOT NULL,
    stage TEXT NOT NULL,
    expected_close TEXT NOT NULL,
    stage_history TEXT NOT NULL,
    PRIMARY KEY (tenant_id, company_domain)
  );

CREATE FUNCTION dazl_guard_tomb_company_deals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  IF (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tomb_company_deals BEFORE INSERT ON company_deals FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_company_deals();

CREATE FUNCTION dazl_guard_tomb_upd_company_deals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  PERFORM pg_advisory_xact_lock_shared(hashtext(OLD.tenant_id));
  IF (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id)))) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tomb_upd_company_deals BEFORE UPDATE OF tenant_id ON company_deals FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_upd_company_deals();
