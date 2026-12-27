import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { GET, POST } from '../../app/api/home/goal/route.ts'
import { pgDb, setDb, sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { deleteTenant, exportTenant } from '../../lib/tenant/lifecycle.ts'
import { setUser } from './tenant-route-db.ts'

const schema = process.argv[2]
const raw = schema ? null : new Database(':memory:')
if (raw) migrateAllSqlite(raw)
const db = raw ? sqliteDb(raw) : pgDb({ connectionString: process.env.DAZL_TEST_PG_URL!, searchPath: schema })
setDb(db)

const workspace = { id: 'revenue-workspace', business_name: 'Disposable workspace' }
const separate = { ...workspace, id: 'separate-workspace' }
const initial = { description: 'Revenue from inbound and outbound', target: 12000.25, dueDate: '2027-03-31' }
const revised = { description: 'Revenue from deals and customer growth', target: 15000.5, dueDate: '2027-06-30' }
const post = (goal: unknown, tenantId = workspace.id, origin = 'http://localhost') => POST(new NextRequest('http://localhost/api/home/goal', {
  method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', origin }, body: JSON.stringify({ tenantId, goal }),
}))
async function read(goal: typeof initial | null, tenantId = workspace.id, canEdit = true) {
  const response = await GET()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { goal, tenantId, canEdit })
}

try {
  assert.equal((await GET()).status, 401)
  assert.equal((await post(initial)).status, 401)
  setUser(workspace)
  await read(null)
  assert.equal((await post(initial, workspace.id, 'https://other.invalid')).status, 403)
  assert.equal((await post({ ...initial, dueDate: '2027-02-29' })).status, 400)
  assert.equal((await post({ ...initial, target: '12000.25' })).status, 400)
  assert.equal((await post({ ...initial, description: ' ' })).status, 400)
  assert.equal((await post(undefined)).status, 400, 'an omitted goal is not a request to clear')
  const saved = await post(initial)
  assert.equal(saved.status, 200)
  assert.deepEqual(await saved.json(), { goal: initial })

  setUser({ ...workspace, actorId: 'viewer', role: 'viewer' })
  await read(initial, workspace.id, false)
  assert.equal((await post(revised)).status, 403)
  assert.equal((await post(null)).status, 403)
  setUser(separate)
  await read(null, separate.id)
  assert.equal((await post(revised)).status, 409)
  assert.equal((await post(null)).status, 409)
  assert.equal((await post(initial, separate.id)).status, 200)

  setUser({ ...workspace, actorId: 'operator', role: 'operator' })
  await read(initial)
  assert.equal((await post(revised)).status, 200)
  setUser(workspace)
  await read(revised)
  assert.deepEqual((await exportTenant(db, workspace.id)).tables.workspace_goals, [{
    tenant_id: workspace.id, description: revised.description, target: revised.target, due_date: revised.dueDate,
  }])
  assert.equal((await post(null)).status, 200)
  setUser({ ...workspace, actorId: 'operator', role: 'operator' })
  await read(null)
  setUser(separate)
  await read(initial, separate.id)

  await deleteTenant(db, separate.id, { policy: { suppressions: 'erase' }, requestedBy: separate.id, until: 'requested' })
  assert.equal((await post(revised, separate.id)).status, 404)
  assert.equal((await post(null, separate.id)).status, 404)
  await read(initial, separate.id)
  const deleted = await deleteTenant(db, separate.id, { policy: { suppressions: 'erase' }, requestedBy: separate.id })
  assert.equal(deleted.state, 'completed')
  await read(null, separate.id)
} finally { await db.close() }
