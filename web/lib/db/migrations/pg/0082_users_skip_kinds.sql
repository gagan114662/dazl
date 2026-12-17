-- users.skip_kinds: the seller's own list of kinds of organisation not to approach, as typed in Settings (one line of
-- text, at most 600 characters; lib/search/skip-kinds.ts splits it). Every search carries these first among its rival
-- kinds. NULL means none: rows that existed before this column read NULL, unchanged. SQLite: migrateAuth
-- (lib/db/sqlite-store.ts).
ALTER TABLE users ADD COLUMN skip_kinds TEXT;
