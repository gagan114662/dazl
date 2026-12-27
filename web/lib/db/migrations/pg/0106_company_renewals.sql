-- SQLite: migrateCompanyRenewals (lib/scan/company-renewal.ts).
CREATE TABLE company_renewals (
    tenant_id TEXT NOT NULL,
    company_domain TEXT NOT NULL,
    renewal_date TEXT NOT NULL,
    PRIMARY KEY (tenant_id, company_domain)
  );

CREATE INDEX company_renewals_due ON company_renewals (tenant_id, renewal_date, company_domain);

CREATE FUNCTION dazl_guard_tomb_company_renewals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  IF (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tomb_company_renewals BEFORE INSERT ON company_renewals FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_company_renewals();

CREATE FUNCTION dazl_guard_tomb_upd_company_renewals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  PERFORM pg_advisory_xact_lock_shared(hashtext(OLD.tenant_id));
  IF (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id)))) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tomb_upd_company_renewals BEFORE UPDATE OF tenant_id ON company_renewals FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_upd_company_renewals();
