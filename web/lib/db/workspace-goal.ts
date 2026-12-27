import type Database from 'better-sqlite3'
import type { Db } from './client.ts'

export type WorkspaceGoal = { description: string; target: number; dueDate: string }

export function migrateWorkspaceGoals(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_goals (
    tenant_id TEXT NOT NULL PRIMARY KEY,
    description TEXT NOT NULL,
    target REAL NOT NULL,
    due_date TEXT NOT NULL
  )`)
}

export async function readWorkspaceGoal(db: Db, tenantId: string): Promise<WorkspaceGoal | null> {
  return await db.get<WorkspaceGoal>('SELECT description, target, due_date AS "dueDate" FROM workspace_goals WHERE tenant_id = ?', [tenantId]) ?? null
}

export async function writeWorkspaceGoal(db: Db, tenantId: string, goal: WorkspaceGoal | null): Promise<boolean> {
  return db.tx(function* (tx) {
    // Use the same lock as tenant erasure, so an already-started erasure refuses both edits and clears.
    if (tx.kind === 'pg') yield* tx.get('SELECT pg_advisory_xact_lock_shared(hashtext(?))', [tenantId])
    if (yield* tx.get('SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = ?', [tenantId])) return false
    if (goal) {
      yield* tx.run(`INSERT INTO workspace_goals (tenant_id, description, target, due_date) VALUES (?, ?, ?, ?)
        ON CONFLICT (tenant_id) DO UPDATE SET description = excluded.description, target = excluded.target, due_date = excluded.due_date`,
      [tenantId, goal.description, goal.target, goal.dueDate])
    } else {
      yield* tx.run('DELETE FROM workspace_goals WHERE tenant_id = ?', [tenantId])
    }
    return true
  })
}
