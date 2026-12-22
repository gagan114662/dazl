import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { saveKey } from '../../lib/llm/key-store.ts'
import { POST } from '../../app/api/scan/route.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'

// Release isolation: admission on a candidate must not leave an ordinary job that the live worker could claim.
test('admission binds the accepting release before making a job visible', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-release-admission-'))
  const raw = new Database(':memory:')
  const cwd = process.cwd()
  t.after(() => { process.chdir(cwd); raw.close(); rmSync(dir, { recursive: true, force: true }) })
  const candidate = join(dir, 'candidate'), live = join(dir, 'live'), current = join(dir, 'current')
  mkdirSync(candidate); mkdirSync(live); symlinkSync(live, current, 'dir')
  const build = randomBytes(20).toString('hex')
  Object.assign(process.env, { DAZL_RELEASE: candidate, DAZL_LIVE_LINK: current, DAZL_COMMIT_SHA: build,
    DAZL_MASTER_KEY: randomBytes(32).toString('base64') })
  process.chdir(candidate)
  migrateAllSqlite(raw)
  const tenant = randomBytes(16).toString('hex')
  saveKey(raw, tenant, 'anthropic', 'sk-ant-api03-fixture-not-a-live-provider-key')
  setScanDb(raw); setUser({ id: tenant, business_name: 'Shoreline Inventory' })

  const answer = await POST(new NextRequest('http://localhost/api/scan', { method: 'POST',
    headers: { 'content-type': 'application/json', host: 'localhost', 'idempotency-key': 'shoreline-fall-expansion' },
    body: JSON.stringify({ business_name: 'Shoreline Inventory', industry: 'Independent retailers', location: 'Toronto' }) }))
  assert.equal(answer.status, 202)
  const { job_id } = await answer.json() as { job_id: string }
  assert.deepEqual({ ...raw.prepare('SELECT user_id, status, run_on, operation_key FROM scan_jobs WHERE id = ?').get(job_id) as object },
    { user_id: tenant, status: 'pending', run_on: build, operation_key: 'shoreline-fall-expansion' })
})
