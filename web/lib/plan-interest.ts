// GetFoolish/dazl-qa#2, owner decision 2026-12-08: a person refused a search while no plan can be bought may leave
// their email to be told when plans open (the box: app/app/plan-interest-box.tsx; the words: lib/plan-interest-copy.ts).
// This is the store: one row per account, written once. Nothing here sends an email.
//
// The sign-up belongs to the PERSON, not to a workspace. What is kept, and nothing else: the account (user_id), the
// workspace the refusal happened in (workspace_id, a record only: nothing is keyed or deleted by it), the address the
// box showed at the press (email), the refusal that led to the press (reason, from a fixed list), when, and when the
// operator recorded that the one email was sent (notified_at, NULL until then).
// The address to mail is the account's CURRENT one (users.email, read at export time), so a person who changes their
// email is mailed at the new one; the stored address is only what they saw.
// "Once": the operator exports the rows not yet mailed and marks that batch (markPlanInterestNotified); a marked row
// never appears in that export again. "Nothing else", and a way out: the person can withdraw, which deletes the row.
// user_id is the row's tenant column (lib/tenant/scope.ts: an account's own workspace id is its users.id), so the
// account's data export carries the row and the account's deletion erases it (lib/tenant/lifecycle.ts). Deleting some
// other workspace never touches it. Postgres: lib/db/migrations/pg/0080_plan_interest.sql.
import type Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import type { Db } from './db/client.ts'

export function migratePlanInterest(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plan_interest (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 320),
      reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 40),
      created_at INTEGER NOT NULL,
      notified_at INTEGER
    );
  `)
}

const num = (v: unknown): number | null => v === null || v === undefined ? null : Number(v)
// email_shown: the address the box named when the button was pressed (not necessarily the account's address now).
export interface PlanInterest { email_shown: string; reason: string; created_at: number; notified_at: number | null }

// The account's own sign-up, or null. Only ever read by account: no caller can name another one's.
export async function readPlanInterest(db: Db, userId: string): Promise<PlanInterest | null> {
  const r = await db.get<PlanInterest>('SELECT email AS email_shown, reason, created_at, notified_at FROM plan_interest WHERE user_id = ?', [userId])
  return r ? { email_shown: r.email_shown, reason: r.reason, created_at: Number(r.created_at), notified_at: num(r.notified_at) } : null
}

// Saves the account's sign-up once. A repeat (a second press, two presses at once, a press from another workspace or
// after the account's address changed) changes nothing: created false.
export async function savePlanInterest(db: Db, i: { userId: string; workspaceId: string; email: string; reason: string }, now = Math.floor(Date.now() / 1000)): Promise<{ created: boolean }> {
  const r = await db.run('INSERT INTO plan_interest (id, user_id, workspace_id, email, reason, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id) DO NOTHING',
    [randomBytes(16).toString('hex'), i.userId, i.workspaceId, i.email, i.reason, now])
  return { created: r.changes === 1 }
}

// "Don't email me": deletes the account's own row. True when there was one.
export async function withdrawPlanInterest(db: Db, userId: string): Promise<boolean> {
  return (await db.run('DELETE FROM plan_interest WHERE user_id = ?', [userId])).changes > 0
}

// The operator's read (GET /api/internal/plan-interest): how many accounts asked and, newest first, each account, the
// address to mail (the account's current one), the address shown at the press, the reason, when, and when it was
// recorded as mailed. unnotified: only the accounts not yet recorded as mailed, which is what a mailing exports.
export const PLAN_INTEREST_LIST_MAX = 5000
export interface PlanInterestRow { user_id: string; email: string; email_shown: string; reason: string; created_at: number; notified_at: number | null }
const LIST_COLUMNS = 'p.user_id, coalesce(u.email, p.email) AS email, p.email AS email_shown, p.reason, p.created_at, p.notified_at FROM plan_interest p LEFT JOIN users u ON u.id = p.user_id'
const LIST_ALL_SQL = `SELECT ${LIST_COLUMNS} ORDER BY p.created_at DESC, p.id DESC LIMIT ${PLAN_INTEREST_LIST_MAX}`
const LIST_UNNOTIFIED_SQL = `SELECT ${LIST_COLUMNS} WHERE p.notified_at IS NULL ORDER BY p.created_at DESC, p.id DESC LIMIT ${PLAN_INTEREST_LIST_MAX}`
export async function listPlanInterest(db: Db, o: { unnotified?: boolean } = {}): Promise<{ count: number; rows: PlanInterestRow[] }> {
  const count = Number((await db.get<{ n: number }>(o.unnotified ? 'SELECT count(*) AS n FROM plan_interest WHERE notified_at IS NULL' : 'SELECT count(*) AS n FROM plan_interest'))?.n ?? 0)
  const rows = await db.all<PlanInterestRow>(o.unnotified ? LIST_UNNOTIFIED_SQL : LIST_ALL_SQL)
  return { count, rows: rows.map(r => ({ user_id: r.user_id, email: r.email, email_shown: r.email_shown, reason: r.reason, created_at: Number(r.created_at), notified_at: num(r.notified_at) })) }
}

// Records that the one email was sent to these accounts (POST /api/internal/plan-interest). Only rows not yet marked
// change, so the first time stands and the answer is how many were newly marked. One transaction: a batch is marked
// whole or not at all.
export async function markPlanInterestNotified(db: Db, userIds: string[], now = Math.floor(Date.now() / 1000)): Promise<number> {
  const ids = [...new Set(userIds)]
  if (!ids.length) return 0
  return db.tx(function* (tx) {
    let marked = 0
    for (const id of ids) marked += (yield* tx.run('UPDATE plan_interest SET notified_at = ? WHERE user_id = ? AND notified_at IS NULL', [now, id])).changes
    return marked
  })
}
