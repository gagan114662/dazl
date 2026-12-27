import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import type { Db } from '../lib/db/client.ts'
import { readConnectionHealth } from '../lib/settings/connection-health.ts'

type SqlValue = string | number | null
type FixtureDb = {
  exec(sql: string): void
  prepare(sql: string): { get(...params: SqlValue[]): Record<string, unknown> | undefined }
  close(): void
}

// The test runner uses Node 22, but the project's Node 20 type declarations predate node:sqlite.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => FixtureDb
}
const reader = (raw: FixtureDb) => ({
  get: async <T>(sql: string, params: SqlValue[] = []) => raw.prepare(sql).get(...params) as T | undefined,
}) as Pick<Db, 'get'>

test('#2352 reads only the active workspace and clears a mailbox error when it reconnects', async () => {
  const raw = new DatabaseSync(':memory:')
  try {
    raw.exec(`
      CREATE TABLE mailbox_connections (tenant_id TEXT, provider TEXT, imap_state TEXT, imap_read_at INTEGER, created_at TEXT);
      INSERT INTO mailbox_connections VALUES ('own', 'smtp', 'sign_in', 1700000000, '2023-01-01T00:00:00.000Z'),
        ('other', 'outlook', 'timeout', 1900000000, '2023-01-01T00:00:00.000Z'),
        ('smtp-only', 'smtp', NULL, NULL, '2025-01-01T00:00:00.000Z'),
        ('outlook-only', 'outlook', NULL, NULL, '2025-01-01T00:00:00.000Z'),
        ('stale-cursor', 'smtp', NULL, 1700000000, '2025-01-01T00:00:00.000Z'),
        ('invalid-date', 'outlook', NULL, NULL, 'not-a-date');
      CREATE TABLE gmail_accounts (tenant_id TEXT, connected_at INTEGER, status TEXT);
      INSERT INTO gmail_accounts VALUES ('other', 1900000000, 'needs_reconnect');
      CREATE TABLE tenant_connectors (tenant_id TEXT, connector TEXT, enabled INTEGER, created_at INTEGER);
      INSERT INTO tenant_connectors VALUES ('own', 'crm', 1, 10), ('other', 'crm', 1, 10);
      CREATE TABLE connector_audit (tenant_id TEXT, connector TEXT, status TEXT, created_at INTEGER, insert_seq INTEGER);
      INSERT INTO connector_audit VALUES ('own', 'crm:hubspot', 'ok', 20, 1), ('own', 'crm:hubspot', 'worker_error', 30, 2),
        ('own', 'crm:pipedrive', 'uncertain', 40, 3), ('other', 'crm:hubspot', 'uncertain', 50, 4);
      CREATE TABLE calcom_hooks (tenant_id TEXT, created_at INTEGER);
      INSERT INTO calcom_hooks VALUES ('own', 25), ('other', 10);
      CREATE TABLE calcom_bookings (tenant_id TEXT, created_at INTEGER);
      INSERT INTO calcom_bookings VALUES ('own', 15), ('other', 90);
    `)
    const db = reader(raw)
    const read = () => readConnectionHealth(db, db, 'own', async () => 'hubspot')
    const first = await read()
    assert.equal(first.incomplete, false)
    assert.deepEqual(first.connections.map(row => row.id), ['mailbox', 'crm', 'calendar'])
    assert.match(first.connections[0].error ?? '', /refused the app password/)
    assert.equal(first.connections[0].lastWorkedAt, 1700000000)
    assert.equal(first.connections[0].lastWorkedLabel, 'Last successful reply read')
    for (const tenant of ['smtp-only', 'outlook-only', 'stale-cursor']) {
      const { connections } = await readConnectionHealth(db, db, tenant, async () => null)
      assert.equal(connections[0].lastWorkedAt, 1735689600, tenant)
      assert.equal(connections[0].lastWorkedLabel, 'Last verified connection', tenant)
    }
    assert.equal((await readConnectionHealth(db, db, 'invalid-date', async () => null)).connections[0].lastWorkedAt, null)
    assert.match(first.connections[1].error ?? '', /push failed/)
    assert.equal(first.connections[1].lastWorkedAt, 20)
    assert.equal(first.connections[2].lastWorkedAt, null)
    const before = raw.prepare('SELECT total_changes() AS count').get()?.count
    assert.equal((await read()).connections.length, 3)
    assert.equal(raw.prepare('SELECT total_changes() AS count').get()?.count, before, 'loading Settings writes nothing')
    raw.exec(`
      UPDATE mailbox_connections SET imap_state = NULL WHERE tenant_id = 'own';
      UPDATE tenant_connectors SET created_at = 35 WHERE tenant_id = 'own' AND connector = 'crm';
      INSERT INTO connector_audit VALUES ('own', 'crm:hubspot', 'worker_error', 35, 5);
    `)
    const reconnected = await read()
    assert.equal(reconnected.connections[0].error, null)
    assert.equal(reconnected.connections[1].error, null)
    assert.equal(reconnected.connections[1].lastWorkedAt, null)
    assert.deepEqual((await readConnectionHealth(db, db, 'unconnected', async () => null)).connections, [])
    const unreadable = await readConnectionHealth(db, db, 'own', async () => { throw Error('internal detail') })
    assert.equal(unreadable.connections[1].error, 'The saved CRM connection could not be read.')
    assert.equal(unreadable.connections.length, 3, 'an unreadable CRM leaves other connection rows visible')
    raw.exec("INSERT INTO gmail_accounts VALUES ('own', 1700000040, 'needs_reconnect')")
    const gmail = (await read()).connections.find(row => row.id === 'gmail')
    assert.equal(gmail?.error, 'Gmail needs to be reconnected.')
    assert.equal(gmail?.lastWorkedAt, 1700000040)
    assert.equal(gmail?.reconnectHref, '/app/connect-gmail')
    raw.exec("UPDATE gmail_accounts SET status = 'active' WHERE tenant_id = 'own'")
    assert.equal((await read()).connections.find(row => row.id === 'gmail')?.error, null)
    raw.exec("DROP TABLE calcom_bookings")
    const partial = await read()
    assert.equal(partial.incomplete, true)
    assert.deepEqual(partial.connections.map(row => row.id), ['mailbox', 'gmail', 'crm'])
  } finally {
    raw.close()
  }
})
