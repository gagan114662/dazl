-- An unsubscribe blocks every dazl customer from emailing that address (lib/outreach/opt-out-scope.ts), so send checks
-- now look up suppressions by email across workspaces. The primary key (tenant_id, email) can't serve that lookup.
-- SQLite: migrateOutreach (lib/outreach/store.ts).
CREATE INDEX IF NOT EXISTS suppressions_email ON suppressions (email);
