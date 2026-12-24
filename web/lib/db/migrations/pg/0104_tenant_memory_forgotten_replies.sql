-- #2591: the replies a workspace asked its search memory to forget (lib/hermes/memory.ts), each with the newest reply it covers.
ALTER TABLE tenant_memory ADD COLUMN forgotten_replies TEXT NOT NULL DEFAULT '[]';
