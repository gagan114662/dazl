-- SQLite: migrateInboxClaims (lib/outreach/inbox-claim.ts).
CREATE TABLE inbox_thread_claims (
    tenant_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    PRIMARY KEY (tenant_id, thread_id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES memberships (tenant_id, member_id) ON DELETE CASCADE
  );

CREATE INDEX inbox_thread_claims_member ON inbox_thread_claims (tenant_id, member_id);

CREATE FUNCTION dazl_guard_tomb_inbox_thread_claims() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  IF (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tomb_inbox_thread_claims BEFORE INSERT ON inbox_thread_claims FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_inbox_thread_claims();

CREATE FUNCTION dazl_guard_tomb_upd_inbox_thread_claims() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  PERFORM pg_advisory_xact_lock_shared(hashtext(OLD.tenant_id));
  IF (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id)))) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tomb_upd_inbox_thread_claims BEFORE UPDATE OF tenant_id ON inbox_thread_claims FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_upd_inbox_thread_claims();
