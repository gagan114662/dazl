import assert from 'node:assert/strict'
import pg from 'pg'
import { createPasswordUser, createSession, getSessionUser, hashToken } from '../lib/auth-db.ts'
import type { Db } from '../lib/db/client.ts'
import { readScanQuota, savePlan } from '../lib/plans.ts'
import { deleteTenant, tombstone, tombstoneLedgerEntry, reapplyTombstones } from '../lib/tenant/lifecycle.ts'
import { acceptInvitation, changeRole, createInvitation, leave, listMembers, listWorkspaces, switchWorkspace } from '../lib/workspace-members.ts'
import { bothEngines } from './helpers/engines.ts'
import { verifiedWorkspaceRecipient } from '../lib/workspace-recipient.ts'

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

// Workspace erasure must preserve the owner's account and sign-in.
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

// An owner's erasure request must not erase another member's workspace.
bothEngines('a team with another member cannot be tombstoned even by its founder', async ({ db }) => {
  await team(db, true)
  await assert.rejects(deleteTenant(db, TEAM, requests(FOUNDER)), /Other members still use this workspace/)
  assert.equal(await tombstone(db, TEAM), undefined)
  assert.equal((await listMembers(db, TEAM)).find(m => m.member_id === SUCCESSOR)?.role, 'operator')
  assert.ok(await db.get('SELECT 1 FROM scan_jobs WHERE id = ?', [JOB]))
})

// Erasing the former founder must not reassign founder attribution or reset paid usage.
bothEngines('a founder who hands off and leaves can erase their account without touching the team allowance or successor', async ({ db }) => {
  await team(db, true)
  await savePlan(db, TEAM, 'pro')
  await changeRole(db, OWNER, SUCCESSOR, 'owner')
  await leave(db, OWNER)
  assert.deepEqual(await db.get('SELECT created_by FROM organizations WHERE id = ?', [TEAM]), { created_by: FOUNDER }, 'handoff does not name a different founder')
  assert.deepEqual(await verifiedWorkspaceRecipient(db, TEAM), { id: FOUNDER, email: 'mara@northline.example' },
    'the existing founder remains the notification recipient before erasure')
  assert.equal((await deleteTenant(db, FOUNDER, requests(FOUNDER))).state, 'completed')
  assert.equal(await db.get('SELECT 1 FROM users WHERE id = ?', [FOUNDER]), undefined)
  assert.deepEqual(await db.get('SELECT created_by FROM organizations WHERE id = ?', [TEAM]), { created_by: '' }, 'no erased or successor identity becomes the trial sponsor')
  assert.deepEqual(await verifiedWorkspaceRecipient(db, TEAM), { id: SUCCESSOR, email: 'devon@northline.example' },
    'scheduled results and stall alerts retain a verified recipient without changing trial attribution')
  assert.deepEqual((await listMembers(db, TEAM)).map(m => [m.member_id, m.role]), [[SUCCESSOR, 'owner']])
  assert.deepEqual(await readScanQuota(db, TEAM, NOW), { plan: 'pro', used: 1, limit: null, allowed: true })
})

// Workspace erasure must not bypass an active subscription.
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

bothEngines('a Pro plan blocks team erasure without a subscription record', async ({ db }) => {
  await team(db)
  await savePlan(db, TEAM, 'pro')
  await assert.rejects(deleteTenant(db, TEAM, requests(FOUNDER)), /paid plan or checkout/)
  assert.equal(await tombstone(db, TEAM), undefined)
})

bothEngines('an open checkout blocks team erasure before a paid plan begins', async ({ db }) => {
  await team(db)
  await db.run("INSERT INTO tenant_plans (tenant_id, plan, checkout_session_id) VALUES (?, 'free', 'cs_northline')", [TEAM])
  await assert.rejects(deleteTenant(db, TEAM, requests(FOUNDER)), /paid plan or checkout/)
  assert.equal(await tombstone(db, TEAM), undefined)
})

bothEngines('a sole owner cannot erase their last workspace', async ({ db }) => {
  await team(db)
  await db.run('DELETE FROM memberships WHERE tenant_id = ? AND member_id = ?', [FOUNDER, FOUNDER])
  await assert.rejects(deleteTenant(db, TEAM, requests(FOUNDER)), /Keep access to another workspace/)
  assert.equal(await tombstone(db, TEAM), undefined)
})

bothEngines('a founder cannot erase their account while a surviving team has no owner', async ({ db }) => {
  await team(db, true)
  await db.run('DELETE FROM memberships WHERE tenant_id = ? AND member_id = ?', [TEAM, FOUNDER])
  await assert.rejects(deleteTenant(db, FOUNDER, requests(FOUNDER)), /A team you founded has no other owner/)
  assert.ok(await db.get('SELECT id FROM users WHERE id = ?', [FOUNDER]))
  assert.equal(await tombstone(db, FOUNDER), undefined)
})

bothEngines('another account cannot be erased using the requester’s identity', async ({ db }) => {
  await team(db)
  await assert.rejects(deleteTenant(db, SUCCESSOR, requests(FOUNDER)), /Only the account holder/)
  assert.equal(await tombstone(db, SUCCESSOR), undefined)
})

// A workspace pending erasure cannot serve as an account's fallback.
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

// An invitation that is committing must be visible before deletion can tombstone the team.
bothEngines('team deletion waits for an invitation acceptance or refuses the already shared team', async ({ db, kind, url, schema }) => {
  await team(db)
  const email = 'devon@northline.example'
  const invitation = await createInvitation(db, OWNER, email, 'operator')
  const accept = () => acceptInvitation(db, { actorId: SUCCESSOR, email }, invitation.token)
  const erase = () => deleteTenant(db, TEAM, requests(FOUNDER))

  if (kind === 'sqlite') {
    assert.equal((await accept()).joined, true)
    await assert.rejects(erase(), /Other members still use this workspace/)
  } else {
    assert.ok(url && schema, 'the PostgreSQL fixture must provide an isolated schema')
    await db.run(`CREATE FUNCTION pause_invitation() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_advisory_xact_lock(hashtext(current_schema()), 1); RETURN NEW; END $$`)
    await db.run('CREATE TRIGGER a_pause_invitation BEFORE INSERT ON memberships FOR EACH ROW EXECUTE FUNCTION pause_invitation()')
    const gate = new pg.Client({ connectionString: url, options: `-c search_path=${schema}` })
    await gate.connect()
    const pending: Promise<unknown>[] = []
    const waitingFor = async (blocker: number): Promise<number> => {
      const deadline = Date.now() + 4000
      do {
        const row = await db.get<{ pid: number }>(`SELECT DISTINCT pid FROM pg_locks WHERE NOT granted
          AND ? = ANY(pg_blocking_pids(pid)) LIMIT 1`, [blocker])
        if (row) return row.pid
      } while (Date.now() < deadline)
      throw new Error('No transaction reached the expected PostgreSQL lock')
    }
    try {
      const { rows: [coordinator] } = await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid, pg_advisory_lock(hashtext(current_schema()), 1)')
      const join = accept()
      pending.push(Promise.allSettled([join]))
      const joiningPid = await waitingFor(coordinator.pid)
      const deleting = erase()
      pending.push(Promise.allSettled([deleting]))
      await waitingFor(joiningPid)
      await gate.query('SELECT pg_advisory_unlock(hashtext(current_schema()), 1)')
      assert.equal((await join).joined, true)
      await assert.rejects(deleting, /Other members still use this workspace/)
    } finally {
      await gate.end()
      await Promise.allSettled(pending)
    }
  }
  assert.equal(await tombstone(db, TEAM), undefined)
  assert.ok(await db.get('SELECT id FROM scan_jobs WHERE id = ?', [JOB]))
})

// Restoring an older backup must not authorize a different owner's request.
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
