-- SQLite: migrateWorkspaceGoals (lib/db/workspace-goal.ts).
CREATE TABLE workspace_goals (
  tenant_id TEXT NOT NULL PRIMARY KEY,
  description TEXT NOT NULL,
  target DOUBLE PRECISION NOT NULL,
  due_date TEXT NOT NULL
);

CREATE FUNCTION dazl_guard_tomb_workspace_goals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  IF (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tomb_workspace_goals BEFORE INSERT ON workspace_goals FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_workspace_goals();

CREATE FUNCTION dazl_guard_tomb_upd_workspace_goals() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext(NEW.tenant_id));
  PERFORM pg_advisory_xact_lock_shared(hashtext(OLD.tenant_id));
  IF (NEW.tenant_id IS DISTINCT FROM OLD.tenant_id AND ((EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = NEW.tenant_id)) OR (EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = OLD.tenant_id)))) THEN RAISE EXCEPTION 'tenant deleted'; END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER tomb_upd_workspace_goals BEFORE UPDATE OF tenant_id ON workspace_goals FOR EACH ROW EXECUTE FUNCTION dazl_guard_tomb_upd_workspace_goals();
