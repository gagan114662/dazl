// GetFoolish/dazl-qa#2, owner decision 2026-12-08: a person refused a search while no plan can be bought may leave
// their email to be told when plans open (the box: app/app/plan-interest-box.tsx; the words: lib/plan-interest-copy.ts).
// This is the store: one row per account, written once. Nothing here sends an email.
//
// What is kept, and nothing else: the account (user_id), the workspace the refusal happened in (workspace_id), the
// address as the box showed it (email), the refusal that led to the press (reason, from a fixed list) and when.
// user_id is the row's tenant column (lib/tenant/scope.ts: an account's own workspace id is its users.id), so the
// account's data export carries the row and its deletion erases it (lib/tenant/lifecycle.ts), which also erases the
// rows recorded as made in a deleted workspace. Postgres: lib/db/migrations/pg/0080_plan_interest.sql.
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
      created_at INTEGER NOT NULL
    );
  `)
}

export interface PlanInterest { email: string; reason: string; created_at: number }
const READ_SQL = 'SELECT email, reason, created_at FROM plan_interest WHERE user_id = ?'
const row = (r: PlanInterest): PlanInterest => ({ email: r.email, reason: r.reason, created_at: Number(r.created_at) })

// The account's own sign-up, or null. Only ever read by account: no caller can name another one's.
export async function readPlanInterest(db: Db, userId: string): Promise<PlanInterest | null> {
  const r = await db.get<PlanInterest>(READ_SQL, [userId])
  return r ? row(r) : null
}

// Saves the account's sign-up once. A repeat (a second press, two presses at once, a press from another workspace or
// after the account's address changed) changes nothing and answers with the row that is there: created false, and the
// address that was saved the first time.
export async function savePlanInterest(db: Db, i: { userId: string; workspaceId: string; email: string; reason: string }, now = Math.floor(Date.now() / 1000)): Promise<{ email: string; created: boolean }> {
  const r = await db.run('INSERT INTO plan_interest (id, user_id, workspace_id, email, reason, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id) DO NOTHING',
    [randomBytes(16).toString('hex'), i.userId, i.workspaceId, i.email, i.reason, now])
  const saved = await readPlanInterest(db, i.userId)
  if (!saved) throw new Error('plan interest: the row was not saved')
  return { email: saved.email, created: r.changes === 1 }
}

// The operator's read (GET /api/internal/plan-interest): how many accounts asked, and the address, reason and time of
// each, newest first. No account or workspace id.
export const PLAN_INTEREST_LIST_MAX = 5000
export async function listPlanInterest(db: Db): Promise<{ count: number; rows: PlanInterest[] }> {
  const count = Number((await db.get<{ n: number }>('SELECT count(*) AS n FROM plan_interest'))?.n ?? 0)
  const rows = await db.all<PlanInterest>(`SELECT email, reason, created_at FROM plan_interest ORDER BY created_at DESC, id DESC LIMIT ${PLAN_INTEREST_LIST_MAX}`)
  return { count, rows: rows.map(row) }
}
