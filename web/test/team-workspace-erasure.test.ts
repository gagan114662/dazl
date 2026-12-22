import assert from 'node:assert/strict'
import { createPasswordUser, createSession, getSessionUser, hashToken } from '../lib/auth-db.ts'
import { trialPrincipal } from '../lib/billing/trial-budget.ts'
import type { Db } from '../lib/db/client.ts'
import { readScanQuota, savePlan } from '../lib/plans.ts'
import { deleteTenant, tombstone, tombstoneLedgerEntry, reapplyTombstones } from '../lib/tenant/lifecycle.ts'
import { changeRole, leave, listMembers, listWorkspaces, switchWorkspace } from '../lib/workspace-members.ts'
import { bothEngines } from './helpers/engines.ts'

const FOUNDER = 'northline-founder', SUCCESSOR = 'northline-successor', TEAM = 'northline-sales'
const OWNER = { tenantId: TEAM, actorId: FOUNDER, role: 'owner' as const }
const POLICY = { suppressions: 'retain' as const }
const requests = (actorId: string) => ({ actorId, requestedBy: `user:${actorId}`, policy: POLICY })
const NOW = new Date('2026-12-11T15:00:00Z')
const JOB = 'northline-warehouse-search'

async function team(db: Db, shared = false) {
  for (const [id, email, name] of [[FOUNDER, 'mara@northline.example', 'Mara'], [SUCCESSOR, 'devon@northline.example', 'Devon']]) {
    await createPasswordUser({ id, email, name, business_name: 'Northline Studio', password_hash: 'h', salt: 's' }, db)
    await db.run('UPDATE users SET email_verified_at = created_at WHERE id = ?', [id])
  }
  await db.run("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'Northline Sales', 'team', ?, 1)", [TEAM, FOUNDER])
  await db.run("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, 'owner', 1)", [TEAM, FOUNDER])
  if (shared) await db.run("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, 'operator', 2)", [TEAM, SUCCESSOR])
  await db.run(`INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location, created_at)
    VALUES (?, ?, 'done', 'Northline Studio', 'Warehouse logistics', 'Ontario', ?)`, [JOB, TEAM, NOW.getTime() / 1000])
}

// Team erasure follow-up: deleting workspace data is not deleting the owner or signing them out.
bothEngines('a sole owner erases only the team and its data, then continues in their personal workspace', async ({ db }) => {
  await team(db)
  const token = await createSession(FOUNDER, db)
  await switchWorkspace(db, hashToken(token), FOUNDER, TEAM)
  assert.equal((await getSessionUser(token, db))?.tenantId, TEAM)
  const erased = await deleteTenant(db, TEAM, requests(FOUNDER))
  assert.equal(erased.state, 'completed')
  assert.equal(await db.get('SELECT 1 FROM scan_jobs WHERE id = ?', [JOB]), undefined)
  assert.deepEqual(await listWorkspaces(db, FOUNDER), [{ tenant_id: FOUNDER, name: 'Northline Studio', kind: 'personal', role: 'owner' }])
  assert.equal(await getSessionUser(token, db), null, 'a stale request is not run in the personal workspace')
  assert.equal((await getSessionUser(token, db))?.tenantId, FOUNDER)
  assert.equal((await deleteTenant(db, TEAM)).state, 'completed')
})

// Team erasure follow-up: another member's workspace must not be lost at an owner's request.
bothEngines('a team with another member cannot be tombstoned even by its founder', async ({ db }) => {
  await team(db, true)
  await assert.rejects(deleteTenant(db, TEAM, requests(FOUNDER)), /Other members still use this workspace/)
  assert.equal(await tombstone(db, TEAM), undefined)
  assert.equal((await listMembers(db, TEAM)).find(m => m.member_id === SUCCESSOR)?.role, 'operator')
  assert.ok(await db.get('SELECT 1 FROM scan_jobs WHERE id = ?', [JOB]))
})

// Team erasure follow-up: changing owners and erasing the founder must not reset workspace billing or transfer a trial.
bothEngines('a founder who hands off and leaves can erase their account without touching the team allowance or successor', async ({ db }) => {
  await team(db, true)
  await savePlan(db, TEAM, 'pro')
  await changeRole(db, OWNER, SUCCESSOR, 'owner')
  await leave(db, OWNER)
  assert.deepEqual(await db.get('SELECT created_by FROM organizations WHERE id = ?', [TEAM]), { created_by: FOUNDER }, 'handoff does not name a different founder')
  assert.equal((await deleteTenant(db, FOUNDER, requests(FOUNDER))).state, 'completed')
  assert.equal(await db.get('SELECT 1 FROM users WHERE id = ?', [FOUNDER]), undefined)
  assert.deepEqual(await db.get('SELECT created_by FROM organizations WHERE id = ?', [TEAM]), { created_by: '' }, 'the erased account is no longer the trial principal')
  assert.deepEqual((await listMembers(db, TEAM)).map(m => [m.member_id, m.role]), [[SUCCESSOR, 'owner']])
  assert.deepEqual(await readScanQuota(db, TEAM, NOW), { plan: 'pro', used: 1, limit: null, allowed: true })
  assert.equal(await trialPrincipal(db, { tenantId: TEAM, actorId: SUCCESSOR }), null)
  assert.deepEqual(await trialPrincipal(db, { tenantId: SUCCESSOR, actorId: SUCCESSOR }), { id: SUCCESSOR, email: 'devon@northline.example' })
})

// Team erasure follow-up: deletion is not a billing cancellation and must not reset an active paid plan.
bothEngines('a sole owner cannot erase a team until its paid billing has ended', async ({ db }) => {
  await team(db)
  await db.run("INSERT INTO tenant_plans (tenant_id, plan, stripe_subscription_id) VALUES (?, 'pro', 'sub_northline')", [TEAM])
  await assert.rejects(deleteTenant(db, TEAM, requests(FOUNDER)), /paid plan or checkout/)
  assert.equal(await tombstone(db, TEAM), undefined)
  assert.equal((await readScanQuota(db, TEAM, NOW)).used, 1)
  await db.run("UPDATE tenant_plans SET plan = 'free' WHERE tenant_id = ?", [TEAM])
  await db.run("INSERT INTO stripe_ended_subscriptions (subscription_id, tenant_id, ended_at) VALUES ('sub_northline', ?, 1)", [TEAM])
  assert.equal((await deleteTenant(db, TEAM, requests(FOUNDER))).state, 'completed')
})

// Team erasure follow-up: an account needs a surviving workspace, including while team deletion has only been requested.
bothEngines('a pending team erasure cannot substitute for the owner’s remaining workspace', async ({ db }) => {
  await team(db, true)
  await changeRole(db, OWNER, SUCCESSOR, 'owner')
  await leave(db, OWNER)
  const fallback = { tenantId: SUCCESSOR, actorId: SUCCESSOR, role: 'owner' as const }
  await db.run("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, 'owner', 2)", [SUCCESSOR, FOUNDER])
  await deleteTenant(db, TEAM, { ...requests(SUCCESSOR), until: 'requested' })
  await assert.rejects(leave(db, fallback), { message: 'only_workspace' })
  assert.equal((await deleteTenant(db, TEAM, { actorId: SUCCESSOR })).state, 'completed')
})

// Team erasure follow-up: a restore must not let a later owner erase the workspace with a different recorded owner.
bothEngines('restoring an older team state does not change whose erasure request is authorized', async ({ db }) => {
  await team(db, true)
  await changeRole(db, OWNER, SUCCESSOR, 'owner')
  await leave(db, OWNER)
  const ledger = tombstoneLedgerEntry(await deleteTenant(db, TEAM, { ...requests(SUCCESSOR), until: 'requested' }))
  await db.run('DELETE FROM tenant_tombstones WHERE deleted_tenant = ?', [TEAM])
  await db.run('DELETE FROM memberships WHERE tenant_id = ? AND member_id = ?', [TEAM, SUCCESSOR])
  await db.run("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, 'owner', 1)", [TEAM, FOUNDER])
  await assert.rejects(reapplyTombstones(db, [ledger]), /Only the remaining owner can delete this workspace/)
  assert.equal(await tombstone(db, TEAM), undefined)
  assert.ok(await db.get('SELECT 1 FROM scan_jobs WHERE id = ?', [JOB]))
})
