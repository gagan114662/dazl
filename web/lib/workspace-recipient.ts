import type { Db, Tx, TxBody } from './db/client.ts'

export type WorkspaceRecipient = { id: string; email: string }

// Founder attribution remains separate from current ownership so a handoff does
// not mint a fresh trial. Notifications use the founder while that account
// exists, then fall back to the oldest current owner deterministically.
const RECIPIENT_SQL = `SELECT u.id, u.email FROM users u
  WHERE u.email_verified_at IS NOT NULL AND u.id = COALESCE(
    (SELECT founder.id FROM organizations o JOIN users founder ON founder.id = o.created_by WHERE o.id = ?),
    (SELECT owner.id FROM memberships m JOIN users owner ON owner.id = m.member_id
      WHERE m.tenant_id = ? AND m.role = 'owner' ORDER BY m.created_at, m.member_id LIMIT 1),
    ?)`
const args = (tenantId: string) => [tenantId, tenantId, tenantId]

export async function verifiedWorkspaceRecipient(db: Db, tenantId: string): Promise<WorkspaceRecipient | undefined> {
  return db.get<WorkspaceRecipient>(RECIPIENT_SQL, args(tenantId))
}

export function* verifiedWorkspaceRecipientStep(t: Tx, tenantId: string): TxBody<WorkspaceRecipient | undefined> {
  return yield* t.get<WorkspaceRecipient>(RECIPIENT_SQL, args(tenantId))
}
