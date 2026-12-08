// GetFoolish/dazl-qa#2 (owner decision 2026-12-08): the plan_interest table, on SQLite and (with DAZL_TEST_PG_URL) on
// Postgres from its migration. One row per account whatever is pressed, only the listed columns, and the row belongs
// to the account: its data export carries it and its deletion erases it.
import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { listPlanInterest, readPlanInterest, savePlanInterest } from '../lib/plan-interest.ts'
import { tableColumns } from '../lib/db/tenant-guard.ts'
import { deleteTenant, exportTenant, tenantScope, tenantTableCounts } from '../lib/tenant/lifecycle.ts'
import type { Db } from '../lib/db/client.ts'

const A = 'a'.repeat(32), B = 'b'.repeat(32), TEAM = 'c'.repeat(32)
async function accounts(db: Db): Promise<void> {
  for (const [id, email] of [[A, 'ana@example.test'], [B, 'ben@example.test']]) {
    await db.run("INSERT INTO users (id, email, password_hash, salt, business_name, created_at) VALUES (?, ?, 'h', 's', 'w', 1700000000)", [id, email])
    await db.run("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'w', 'personal', ?, 1700000000)", [id, id])
  }
}
const count = async (db: Db) => Number((await db.get<{ n: number }>('SELECT count(*) AS n FROM plan_interest'))!.n)

bothEngines('plan_interest holds exactly the listed columns, and is scoped to the account', async ({ db }) => {
  assert.deepEqual((await tableColumns(db)).get('plan_interest'), ['id', 'user_id', 'workspace_id', 'email', 'reason', 'created_at'])
  assert.deepEqual((await tenantScope(db)).find(s => s.table === 'plan_interest'), { table: 'plan_interest', how: 'direct', col: 'user_id' })
})

bothEngines('a press saves one row; a second press is still one row and still confirmed with the first address', async ({ db }) => {
  await accounts(db)
  assert.equal(await readPlanInterest(db, A), null)
  const first = await savePlanInterest(db, { userId: A, workspaceId: A, email: 'ana@example.test', reason: 'attempts_cap' }, 1765200000)
  assert.deepEqual(first, { email: 'ana@example.test', created: true })
  // pressed again later, from another workspace, after the account's address changed: nothing moves
  const again = await savePlanInterest(db, { userId: A, workspaceId: TEAM, email: 'ana.new@example.test', reason: 'domain_used' }, 1765300000)
  assert.deepEqual(again, { email: 'ana@example.test', created: false })
  assert.equal(await count(db), 1)
  const row = await db.get<Record<string, unknown>>('SELECT * FROM plan_interest')
  assert.match(String(row!.id), /^[0-9a-f]{32}$/)
  assert.deepEqual({ ...row, id: 'x', created_at: Number(row!.created_at) }, { id: 'x', user_id: A, workspace_id: A, email: 'ana@example.test', reason: 'attempts_cap', created_at: 1765200000 })
  assert.deepEqual(await readPlanInterest(db, A), { email: 'ana@example.test', reason: 'attempts_cap', created_at: 1765200000 })
})

bothEngines('two presses at once are one row', async ({ db }) => {
  await accounts(db)
  const both = await Promise.all([1, 2, 3].map(() => savePlanInterest(db, { userId: A, workspaceId: A, email: 'ana@example.test', reason: 'attempts_cap' })))
  assert.equal(both.filter(r => r.created).length, 1)
  assert.equal(await count(db), 1)
})

bothEngines("another account's sign-up is not visible, and each account has its own row", async ({ db }) => {
  await accounts(db)
  await savePlanInterest(db, { userId: A, workspaceId: A, email: 'ana@example.test', reason: 'attempts_cap' }, 1765200000)
  assert.equal(await readPlanInterest(db, B), null)
  await savePlanInterest(db, { userId: B, workspaceId: B, email: 'ben@example.test', reason: 'other' }, 1765200001)
  assert.equal((await readPlanInterest(db, A))!.email, 'ana@example.test')
  assert.equal((await readPlanInterest(db, B))!.email, 'ben@example.test')
  // the operator's read: how many, and who, newest first
  assert.deepEqual(await listPlanInterest(db), { count: 2, rows: [{ email: 'ben@example.test', reason: 'other', created_at: 1765200001 }, { email: 'ana@example.test', reason: 'attempts_cap', created_at: 1765200000 }] })
})

bothEngines('a value outside the listed shape is refused by the table itself', async ({ db }) => {
  await accounts(db)
  await assert.rejects(savePlanInterest(db, { userId: A, workspaceId: A, email: 'x'.repeat(400), reason: 'other' }))
  await assert.rejects(savePlanInterest(db, { userId: A, workspaceId: A, email: 'ana@example.test', reason: 'r'.repeat(41) }))
  assert.equal(await count(db), 0)
})

bothEngines("the account's export carries its row, and nobody else's", async ({ db }) => {
  await accounts(db)
  await savePlanInterest(db, { userId: A, workspaceId: A, email: 'ana@example.test', reason: 'attempts_cap' }, 1765200000)
  await savePlanInterest(db, { userId: B, workspaceId: B, email: 'ben@example.test', reason: 'other' }, 1765200001)
  assert.equal((await tenantTableCounts(db, A)).plan_interest, 1)
  const rows = (await exportTenant(db, A)).tables.plan_interest
  assert.equal(rows.length, 1)
  assert.deepEqual({ ...rows[0], id: 'x', created_at: Number(rows[0].created_at) }, { id: 'x', user_id: A, workspace_id: A, email: 'ana@example.test', reason: 'attempts_cap', created_at: 1765200000 })
})

bothEngines("deleting the account erases its row, keeps other accounts' rows, and refuses a late sign-up for it", async ({ db }) => {
  await accounts(db)
  await savePlanInterest(db, { userId: A, workspaceId: A, email: 'ana@example.test', reason: 'attempts_cap' })
  await savePlanInterest(db, { userId: B, workspaceId: B, email: 'ben@example.test', reason: 'other' })
  const t = await deleteTenant(db, A, { policy: { suppressions: 'erase' }, requestedBy: 'test' })
  assert.equal(t.state, 'completed')
  assert.deepEqual((await db.all<{ user_id: string }>('SELECT user_id FROM plan_interest')).map(r => r.user_id), [B])
  await assert.rejects(savePlanInterest(db, { userId: A, workspaceId: A, email: 'ana@example.test', reason: 'attempts_cap' }), /tenant deleted/)
})

bothEngines('deleting a workspace also erases the sign-ups recorded as made in it', async ({ db }) => {
  await accounts(db)
  // Ben pressed the button while acting in Ana's workspace; his own account is untouched by her deletion, but no row
  // may keep naming the deleted workspace
  await savePlanInterest(db, { userId: B, workspaceId: A, email: 'ben@example.test', reason: 'attempts_cap' })
  await deleteTenant(db, A, { policy: { suppressions: 'erase' }, requestedBy: 'test' })
  assert.equal(await count(db), 0)
  assert.equal(await readPlanInterest(db, B), null)
})
