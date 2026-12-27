import type Database from 'better-sqlite3'
import type { Db, Tx, TxBody } from '../db/client.ts'

export function migrateInboxClaims(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_thread_claims (
    tenant_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    PRIMARY KEY (tenant_id, thread_id),
    FOREIGN KEY (tenant_id, member_id) REFERENCES memberships (tenant_id, member_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS inbox_thread_claims_member ON inbox_thread_claims (tenant_id, member_id)`)
}

export type InboxClaim = { name: string | null; mine: boolean }
type Holder = { member_id: string; name: string | null }
const holderSql = `SELECT c.member_id, u.name FROM inbox_thread_claims c JOIN users u ON u.id = c.member_id
  WHERE c.tenant_id = ? AND c.thread_id = ?`
const showClaim = (row: Holder | undefined, actorId: string): InboxClaim | null => row
  ? { name: row.name?.trim() || null, mine: row.member_id === actorId }
  : null

export async function readInboxClaim(db: Db, tenantId: string, threadId: string, actorId: string): Promise<InboxClaim | null> {
  return showClaim(await db.get<Holder>(holderSql, [tenantId, threadId]), actorId)
}

export async function changeInboxClaim(db: Db, tenantId: string, threadId: string, actorId: string, action: 'claim' | 'release') {
  return db.tx(function* (t: Tx): TxBody<{ claim: InboxClaim | null; conflict: boolean }> {
    const key = [tenantId, threadId]
    if (action === 'claim') {
      yield* t.run(`INSERT INTO inbox_thread_claims (tenant_id, thread_id, member_id) VALUES (?, ?, ?)
        ON CONFLICT (tenant_id, thread_id) DO NOTHING`, [...key, actorId])
    } else {
      yield* t.run('DELETE FROM inbox_thread_claims WHERE tenant_id = ? AND thread_id = ? AND member_id = ?', [...key, actorId])
    }
    const claim = showClaim(yield* t.get<Holder>(holderSql, key), actorId)
    return { claim, conflict: claim !== null && !claim.mine }
  })
}
