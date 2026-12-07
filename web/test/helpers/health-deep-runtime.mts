// Runs the real /api/health and /api/health/deep handlers on a migrated throwaway SQLite store (see
// test/health-deep.test.ts). /api/health must answer exactly as before, whatever the deep check says.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { setScanDb } from './tenant-route-db.ts'
import { setErrorSinks } from '../../lib/ops/errors.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { STALE_RUNNING_S } from '../../lib/scan/store.ts'

delete process.env.DAZL_ENV
delete process.env.DAZL_TRIAL_ANTHROPIC_KEY
const lite = new Database(':memory:'); migrateAllSqlite(lite); setScanDb(lite)
const restore = setErrorSinks([])

test('health and deep health routes', async () => {
  const { GET: health } = await import('../../app/api/health/route.ts')
  const { GET: deep } = await import('../../app/api/health/deep/route.ts')
  const readHealth = async () => {
    const res = await health(), body = await res.json()
    assert.equal(res.headers.get('cache-control'), 'no-store')
    // the fields the deploy and the acceptance checks read: nothing added, nothing removed
    assert.deepEqual(Object.keys(body).sort(), ['checks', 'commit', 'db', 'instance', 'ok'])
    assert.deepEqual(Object.keys(body.checks).sort(), ['postgres', 'sqlite'])
    assert.deepEqual(Object.keys(body.checks.sqlite).sort(), ['ms', 'ok'])
    assert.deepEqual([res.status, body.ok, body.db, body.checks.postgres], [200, true, 'sqlite', { ok: true, skipped: 'not_configured' }])
    return body
  }
  const before = await readHealth()

  // deep: no credential and a stuck scan, so 503, both named
  const now = Math.floor(Date.now() / 1000)
  lite.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, created_at) VALUES ('stuck', 'tenant', 'Name', 'industry', 'place', ?)").run(now - 9999)
  lite.prepare("UPDATE scan_jobs SET status = 'running', claimed_at = ? WHERE id = 'stuck'").run(now - STALE_RUNNING_S - 60)
  const d = await deep(), db = await d.json()
  assert.equal(d.status, 503, JSON.stringify(db))
  assert.equal(d.headers.get('cache-control'), 'no-store')
  assert.deepEqual(db.failing, ['scan_progress', 'provider_credential'])
  assert.equal(db.checks.db_write.ok, true)
  assert.equal(db.commit, before.commit)

  // /api/health does not follow the deep check: still 200, same fields, same commit and instance
  const after = await readHealth()
  assert.deepEqual([after.commit, after.instance, after.db], [before.commit, before.instance, before.db])
  // and it does not write: the deep check's one row is the only thing in the table besides the queue's own
  assert.equal((lite.prepare("SELECT count(*) AS c FROM work_queue_meta WHERE k LIKE 'health:%'").get() as { c: number }).c, 1)
  console.log('HEALTH_DEEP_ROUTES ok')
})

test.after(() => restore())
