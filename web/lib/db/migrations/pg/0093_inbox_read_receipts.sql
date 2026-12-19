-- #2329 Backfill only existing messages under the previous read rule. From here on,
-- an imported reply starts unread regardless of its provider timestamp.
ALTER TABLE inbound_messages ADD COLUMN inbox_read_at BIGINT;
UPDATE inbound_messages AS m SET inbox_read_at = rd.read_upto
FROM inbox_thread_reads AS rd
WHERE rd.tenant_id = m.tenant_id AND rd.thread_id = m.thread_id AND m.received_at <= rd.read_upto;
