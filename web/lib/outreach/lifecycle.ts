// Prospect lifecycle conversion (#417): when a prospect signs up, activates or pays, any acquisition work
// already queued for them must stop before the next send, atomically and idempotently; future autopilot
// plays must not pick them up again. Matching is by EXACT normalized email only - an unrelated same-name
// signup matches nothing, and ambiguous identity is never guessed.
//
// Authority boundary: only a VERIFIED identity converts. A password signup queues a durable PENDING event
// (no cancels, no exclusion) that activates when the address is verified (verifyEmail, resetPassword, or a
// Google sign-in to the same address); a Google account is verified by construction and converts at
// creation; a payment converts the bound checkout account's email once verified, and stays pending until it
// is. An unverified typed email can never suppress any work.
//
// Who it stops: ONLY dazl's own outreach, the growth workspace named by DAZL_GROWTH_TENANT_ID. A dazl account is
// dazl's business, not a customer's: another tenant's cold sequences, follow-ups and held first touches to the
// same address run on untouched, and no 'converted' hold or copy ever shows them (that would tell a customer who
// has a dazl account). Unset, a conversion stops nobody's work; the event is still recorded. Opt-outs are a
// separate mechanism (suppressions, service.ts suppress/isSuppressed) and nothing here reads or changes them.
//
// Scope and boundaries:
// - Cancels AUTOMATED pending work: scheduler-held first touches, approved/active cold sequences, open warm
//   follow-up threads. Manual drafts (never scheduler-held) are the tenant's own action and are left alone.
//   In-flight 'sending' rows are not retracted; everything still pending is.
// - Rows are STOPPED with a terminal conversion reason, never deleted: experiment attribution
//   (outreach_signal_context snapshots) and history are preserved.
// - The stop is also the TRANSITION: the growth tenant, when it had work stopped, enrolls the address in its
//   onboarding path in the same transaction, only under an active opted-in policy (onboarding-policy.ts);
//   without one nothing replaces the stopped campaign.
// - This is not a suppression: no suppressions row is written, so transactional service mail to the now-
//   customer is unaffected. Marketing cold plays stop through the mechanisms here.
// - Re-recording the same event is a no-op (event key is the primary key) and the cancels are status-guarded,
//   so retries and restarts cannot resurrect a stopped step.
// - The table is global by design (NOT_DIRECT in test/helpers/tenant-tables.ts): conversion is account-level,
//   and only the growth tenant's queued work is stopped by it. account_tenant is attribution only, never a scope.
import { randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { stopSequenceForThread } from './sequences.ts'
import { tableExists } from './send-budget.ts'
import { transitionToOnboarding, transitionToOnboardingTx } from './onboarding-policy.ts'
import { POLICY_STOP, displayStopReason, displayAuditDetail } from './stop-reason.ts'
export { POLICY_STOP, displayStopReason, displayAuditDetail }

export type LifecycleKind = 'signup' | 'activation' | 'payment'

// Tenant-facing stop/audit rendering lives in stop-reason.ts (standalone: autopilot.ts must not
// import this module, it would cycle through sequences.ts). Re-exported here for existing callers.


export function migrateLifecycle(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lifecycle_events (
      event_key      TEXT PRIMARY KEY,
      kind           TEXT NOT NULL CHECK (kind IN ('signup','activation','payment')),
      email          TEXT NOT NULL,
      account_tenant TEXT,
      created_at     INTEGER NOT NULL,
      activated_at   INTEGER
    );
    CREATE INDEX IF NOT EXISTS lifecycle_events_email ON lifecycle_events (email);
  `)
  try { db.exec('ALTER TABLE lifecycle_events ADD COLUMN activated_at INTEGER') } catch { /* exists */ }
}

export const normalizeLifecycleEmail = (email: string): string => email.trim().toLowerCase().slice(0, 200)

// dazl's own growth workspace, the only tenant a conversion stops (read as search/tinyfish.ts does: trimmed, blank = unset).
export const growthTenantId = (env: Record<string, string | undefined> = process.env): string | null => env.DAZL_GROWTH_TENANT_ID?.trim() || null

// The exact-email exclusion used by the autopilot candidate prefilter: for the growth tenant's jobs only, a lead whose
// own contact OR whose crawled published email matches an ACTIVATED conversion is never a cold-play candidate again. A
// pending (unverified) event excludes nothing. One bound parameter: growthTenantId() ?? '' (blank is never a tenant id,
// so unset excludes nothing); any other tenant's job skips the exclusion.
export const LIFECYCLE_NOT_CONVERTED = `(j.user_id <> ? OR (NOT EXISTS (SELECT 1 FROM lifecycle_events le WHERE le.activated_at IS NOT NULL AND le.email = lower(trim(l.contact)))
       AND NOT EXISTS (SELECT 1 FROM lifecycle_events le JOIN lead_enrichments e2 ON e2.lead_id = l.id AND e2.tenant_id = j.user_id AND e2.connector = 'sitecrawl' AND e2.kind = 'email' WHERE le.activated_at IS NOT NULL AND le.email = lower(trim(e2.value)))))`

// Stops every automated pending acquisition step the GROWTH tenant has addressed to that exact email; no other
// tenant's rows are read or touched, and with no growth tenant configured nothing is. Runs inside the caller's
// transaction. Returns the number of rows stopped.
function cancelPendingFor(db: Database.Database, email: string, kind: LifecycleKind, now: number): number {
  const growth = growthTenantId()
  if (!growth) return 0
  const reason = POLICY_STOP
  let stopped = 0
  const tenants = new Set<string>() // the growth tenant, when this conversion stopped any of its work
  // Approved/active cold sequences: the audited stop path.
  const seqs = db.prepare("SELECT tenant_id, lead_id FROM sequences WHERE tenant_id = ? AND status IN ('approved','active') AND lower(trim(to_email)) = ?").all(growth, email) as { tenant_id: string; lead_id: string }[]
  for (const s of seqs) { stopSequenceForThread(db, s.tenant_id, s.lead_id, 'stopped', reason, now); stopped++; tenants.add(s.tenant_id) }
  // Open warm follow-up threads.
  for (const r of db.prepare('SELECT DISTINCT tenant_id FROM followup_threads WHERE tenant_id = ? AND stopped IS NULL AND lower(trim(to_email)) = ?').all(growth, email) as { tenant_id: string }[]) tenants.add(r.tenant_id)
  stopped += (db.prepare('UPDATE followup_threads SET stopped = ? WHERE tenant_id = ? AND stopped IS NULL AND lower(trim(to_email)) = ?').run(reason.slice(0, 40), growth, email) as { changes: number }).changes
  // Scheduler-held first touches (autopilot queue). Manual drafts carry no hold record and are untouched.
  for (const r of db.prepare("SELECT DISTINCT tenant_id FROM outreach_messages WHERE tenant_id = ? AND status IN ('draft','approved') AND hold_reason IS NOT NULL AND lower(trim(to_email)) = ?").all(growth, email) as { tenant_id: string }[]) tenants.add(r.tenant_id)
  stopped += (db.prepare("UPDATE outreach_messages SET status = 'skipped', error = ?, hold_reason = NULL, hold_until = NULL WHERE tenant_id = ? AND status IN ('draft','approved') AND hold_reason IS NOT NULL AND lower(trim(to_email)) = ?").run(reason, growth, email) as { changes: number }).changes
  // The transition, in the same transaction: the growth tenant moves the address onto ITS OWN opted-in
  // onboarding path, and only where it holds an active policy (onboarding-policy.ts). No policy, no
  // enrollment: the cold campaign never continues as onboarding by default.
  for (const t of tenants) transitionToOnboarding(db, t, email, kind, now)
  return stopped
}

// Records a VERIFIED conversion and, in the SAME transaction, activates it and stops the pending work.
// When the same event was queued pending (unverified at the time), this activates it. Returns the number of
// rows stopped (0 when the event was already active).
export function recordLifecycleEvent(db: Database.Database, kind: LifecycleKind, rawEmail: string, accountTenant: string | null, now = Math.floor(Date.now() / 1000)): number {
  migrateLifecycle(db)
  const email = normalizeLifecycleEmail(rawEmail)
  if (!email || !email.includes('@')) return 0
  const key = `${kind}|${email}`
  let stopped = 0
  db.transaction(() => {
    const ins = db.prepare('INSERT INTO lifecycle_events (event_key, kind, email, account_tenant, created_at, activated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (event_key) DO NOTHING').run(key, kind, email, accountTenant, now, now)
    const activated = ins.changes === 1 ? 1 : (db.prepare('UPDATE lifecycle_events SET activated_at = ? WHERE event_key = ? AND activated_at IS NULL').run(now, key) as { changes: number }).changes
    if (activated === 1) stopped = cancelPendingFor(db, email, kind, now)
  })()
  return stopped
}

// Queues a durable PENDING conversion for an identity that is not verified yet: no cancels, no autopilot
// exclusion. activateLifecycleFor (or a later verified recordLifecycleEvent) completes it. Returns whether
// the event was newly queued.
export function queuePendingLifecycle(db: Database.Database, kind: LifecycleKind, rawEmail: string, accountTenant: string | null, now = Math.floor(Date.now() / 1000)): boolean {
  migrateLifecycle(db)
  const email = normalizeLifecycleEmail(rawEmail)
  if (!email || !email.includes('@')) return false
  const ins = db.prepare('INSERT INTO lifecycle_events (event_key, kind, email, account_tenant, created_at, activated_at) VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT (event_key) DO NOTHING').run(`${kind}|${email}`, kind, email, accountTenant, now)
  return ins.changes === 1
}

// Ownership of the address is now proven (verification link, reset link, Google sign-in): activate every
// pending conversion queued for it, stopping the queued work for each. Idempotent; returns rows stopped.
export function activateLifecycleFor(db: Database.Database, rawEmail: string, now = Math.floor(Date.now() / 1000)): number {
  migrateLifecycle(db)
  const email = normalizeLifecycleEmail(rawEmail)
  if (!email || !email.includes('@')) return 0
  let stopped = 0
  db.transaction(() => {
    const rows = db.prepare('SELECT event_key, kind FROM lifecycle_events WHERE email = ? AND activated_at IS NULL').all(email) as { event_key: string; kind: LifecycleKind }[]
    for (const r of rows) {
      const u = db.prepare('UPDATE lifecycle_events SET activated_at = ? WHERE event_key = ? AND activated_at IS NULL').run(now, r.event_key) as { changes: number }
      if (u.changes === 1) stopped += cancelPendingFor(db, email, r.kind, now)
    }
  }).immediate()
  return stopped
}

// Fail-closed conversion check at the automated SEND boundaries (#417), for the GROWTH tenant's sends only: any
// other sending tenant (or none configured) is never blocked, so no customer sees a 'converted' hold. For the
// growth tenant an address blocks a send when it has an ACTIVATED conversion, or a PENDING one whose ownership is already proven. The activation drains are
// best-effort by design; a lost drain must never allow mail, so the boundary re-checks ownership itself
// (users is co-located in the app's store). A store without users (pure-outreach unit fixtures) has no
// accounts at all, so a pending row can prove nothing there and does not block.
export function conversionBlockedNow(db: Database.Database, tenantId: string, rawEmail: string): boolean {
  const growth = growthTenantId()
  if (!growth || tenantId !== growth) return false
  migrateLifecycle(db)
  const email = normalizeLifecycleEmail(rawEmail)
  if (!email || !email.includes('@')) return false
  const rows = db.prepare('SELECT activated_at FROM lifecycle_events WHERE email = ?').all(email) as { activated_at: number | null }[]
  if (rows.some(r => r.activated_at !== null)) return true
  if (!rows.length) return false
  if (!tableExists(db, 'users')) return false
  return !!db.prepare('SELECT 1 AS x FROM users WHERE lower(trim(email)) = ? AND email_verified_at IS NOT NULL').get(email)
}

// Progress half of the fail-closed pair: activate every pending conversion whose address is now verified,
// stopping its queued work. Called at the start of each automated send pass so a drain lost at the
// verification boundary completes before that pass's sends. No-op in stores without accounts.
export function drainVerifiedPendingLifecycle(db: Database.Database, now = Math.floor(Date.now() / 1000)): number {
  migrateLifecycle(db)
  if (!tableExists(db, 'users')) return 0
  let stopped = 0
  // Nothing pending is the usual case at the start of a send pass: a plain read, so the pass does not queue for the write lock.
  if (!db.prepare('SELECT 1 FROM lifecycle_events WHERE activated_at IS NULL LIMIT 1').get()) return 0
  db.transaction(() => {
    const rows = db.prepare('SELECT le.event_key, le.kind, le.email FROM lifecycle_events le WHERE le.activated_at IS NULL AND EXISTS (SELECT 1 FROM users u WHERE lower(trim(u.email)) = le.email AND u.email_verified_at IS NOT NULL)').all() as { event_key: string; kind: LifecycleKind; email: string }[]
    for (const r of rows) {
      const u = db.prepare('UPDATE lifecycle_events SET activated_at = ? WHERE event_key = ? AND activated_at IS NULL').run(now, r.event_key) as { changes: number }
      if (u.changes === 1) stopped += cancelPendingFor(db, r.email, r.kind, now)
    }
  }).immediate()
  return stopped
}

// The account a paid checkout binds to (#417): the tenant from client_reference_id/metadata. A personal
// workspace id IS its founder's users.id; otherwise exactly one owner resolves it. Zero or several owners is
// ambiguous and stays unmatched, never guessed. The Stripe-typed customer email is never used: the buyer can
// edit it at checkout, so it proves no ownership.
export function paymentAccountFor(db: Database.Database, tenantId: string): { email: string; verified: boolean } | null {
  const direct = db.prepare('SELECT email, email_verified_at AS v FROM users WHERE id = ?').get(tenantId) as { email: string; v: number | null } | undefined
  if (direct) return { email: direct.email, verified: direct.v !== null }
  const owners = db.prepare("SELECT u.email, u.email_verified_at AS v FROM memberships m JOIN users u ON u.id = m.member_id WHERE m.tenant_id = ? AND m.role = 'owner'").all(tenantId) as { email: string; v: number | null }[]
  if (owners.length !== 1) return null
  return { email: owners[0].email, verified: owners[0].v !== null }
}

// Read side for surfaces that need the terminal conversion reason (and for tests). Activated events only.
export function conversionEventFor(db: Database.Database, rawEmail: string): { kind: LifecycleKind; created_at: number } | null {
  migrateLifecycle(db)
  const r = db.prepare('SELECT kind, created_at FROM lifecycle_events WHERE email = ? AND activated_at IS NOT NULL ORDER BY created_at LIMIT 1').get(normalizeLifecycleEmail(rawEmail)) as { kind: LifecycleKind; created_at: number } | undefined
  return r ?? null
}

// ---------- Db-layer variants for ported routes ----------
// The billing webhook runs where the raw SQLite handle is a trap (a PG deployment): the same conversion, on the
// ported Db layer and SQL both engines accept. The cancel cascade below replicates cancelPendingFor (incl.
// stopSequenceForThread's audited stop) statement for statement; the sync functions stay for the sqlite-side
// callers (the autopilot pass). The auth routes use these (#354). No migrate calls here: the Db layer's schema comes from the
// migrations (sqlite-migrations.ts / pg 0029), as for every ported module.

function* cancelPendingForTx(t: Tx, email: string, kind: LifecycleKind, now: number): TxBody<number> {
  const growth = growthTenantId()
  if (!growth) return 0 // as cancelPendingFor: only the growth tenant's work stops, none when it is unset
  const reason = POLICY_STOP
  let stopped = 0
  const tenants = new Set<string>()
  const seqs = yield* t.all<{ tenant_id: string; lead_id: string }>("SELECT tenant_id, lead_id FROM sequences WHERE tenant_id = ? AND status IN ('approved','active') AND lower(trim(to_email)) = ?", [growth, email])
  for (const s of seqs) {
    const r = yield* t.run("UPDATE sequences SET status = 'stopped', stop_reason = ? WHERE tenant_id = ? AND lead_id = ? AND status IN ('approved','active')", [reason.slice(0, 40), s.tenant_id, s.lead_id])
    if (r.changes > 0) {
      yield* t.run("INSERT INTO autopilot_audit (id, tenant_id, lead_id, message_id, action, detail, created_at) VALUES (?, ?, ?, NULL, 'sequence_stopped', ?, ?)", [randomBytes(12).toString('hex'), s.tenant_id, s.lead_id, reason.slice(0, 200), now])
      stopped++
      tenants.add(s.tenant_id)
    }
  }
  for (const r of yield* t.all<{ tenant_id: string }>('SELECT DISTINCT tenant_id FROM followup_threads WHERE tenant_id = ? AND stopped IS NULL AND lower(trim(to_email)) = ?', [growth, email])) tenants.add(r.tenant_id)
  stopped += (yield* t.run('UPDATE followup_threads SET stopped = ? WHERE tenant_id = ? AND stopped IS NULL AND lower(trim(to_email)) = ?', [reason.slice(0, 40), growth, email])).changes
  for (const r of yield* t.all<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM outreach_messages WHERE tenant_id = ? AND status IN ('draft','approved') AND hold_reason IS NOT NULL AND lower(trim(to_email)) = ?", [growth, email])) tenants.add(r.tenant_id)
  stopped += (yield* t.run("UPDATE outreach_messages SET status = 'skipped', error = ?, hold_reason = NULL, hold_until = NULL WHERE tenant_id = ? AND status IN ('draft','approved') AND hold_reason IS NOT NULL AND lower(trim(to_email)) = ?", [reason, growth, email])).changes
  for (const tenant of tenants) yield* transitionToOnboardingTx(t, tenant, email, kind, now)
  return stopped
}

export async function recordLifecycleEventDb(db: Db, kind: LifecycleKind, rawEmail: string, accountTenant: string | null, now = Math.floor(Date.now() / 1000)): Promise<number> {
  const email = normalizeLifecycleEmail(rawEmail)
  if (!email || !email.includes('@')) return 0
  const key = `${kind}|${email}`
  return db.tx(function* (t) {
    const ins = yield* t.run('INSERT INTO lifecycle_events (event_key, kind, email, account_tenant, created_at, activated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (event_key) DO NOTHING', [key, kind, email, accountTenant, now, now])
    const activated = ins.changes === 1 ? 1 : (yield* t.run('UPDATE lifecycle_events SET activated_at = ? WHERE event_key = ? AND activated_at IS NULL', [now, key])).changes
    if (activated !== 1) return 0
    return yield* cancelPendingForTx(t, email, kind, now)
  })
}

// activateLifecycleFor on the Db layer: every pending conversion for the now-proven address activates, in one
// transaction, stopping the queued work for each. Idempotent; returns rows stopped.
export async function activateLifecycleForDb(db: Db, rawEmail: string, now = Math.floor(Date.now() / 1000)): Promise<number> {
  const email = normalizeLifecycleEmail(rawEmail)
  if (!email || !email.includes('@')) return 0
  return db.tx(function* (t) {
    let stopped = 0
    const rows = yield* t.all<{ event_key: string; kind: LifecycleKind }>('SELECT event_key, kind FROM lifecycle_events WHERE email = ? AND activated_at IS NULL', [email])
    for (const r of rows) {
      const u = yield* t.run('UPDATE lifecycle_events SET activated_at = ? WHERE event_key = ? AND activated_at IS NULL', [now, r.event_key])
      if (u.changes === 1) stopped += yield* cancelPendingForTx(t, email, r.kind, now)
    }
    return stopped
  })
}

export async function queuePendingLifecycleDb(db: Db, kind: LifecycleKind, rawEmail: string, accountTenant: string | null, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  const email = normalizeLifecycleEmail(rawEmail)
  if (!email || !email.includes('@')) return false
  const ins = await db.run('INSERT INTO lifecycle_events (event_key, kind, email, account_tenant, created_at, activated_at) VALUES (?, ?, ?, ?, ?, NULL) ON CONFLICT (event_key) DO NOTHING', [`${kind}|${email}`, kind, email, accountTenant, now])
  return ins.changes === 1
}

export async function paymentAccountForDb(db: Db, tenantId: string): Promise<{ email: string; verified: boolean } | null> {
  const direct = await db.get<{ email: string; v: number | null }>('SELECT email, email_verified_at AS v FROM users WHERE id = ?', [tenantId])
  if (direct) return { email: direct.email, verified: direct.v !== null }
  const owners = await db.all<{ email: string; v: number | null }>("SELECT u.email, u.email_verified_at AS v FROM memberships m JOIN users u ON u.id = m.member_id WHERE m.tenant_id = ? AND m.role = 'owner'", [tenantId])
  if (owners.length !== 1) return null
  return { email: owners[0].email, verified: owners[0].v !== null }
}
