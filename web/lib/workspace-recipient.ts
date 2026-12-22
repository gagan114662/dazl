import type { Tx, TxBody } from './db/client.ts'

export type WorkspaceRecipient = { id: string; email: string }

// A fallback recipient is not a trial sponsor. Matching a user by workspace
// ID is only safe for a legacy account with no organization row.
const RECIPIENT_SQL = `SELECT u.id, u.email FROM users u
  WHERE u.email_verified_at IS NOT NULL AND u.id = COALESCE(
    (SELECT founder.id FROM organizations o JOIN users founder ON founder.id = o.created_by WHERE o.id = ?),
    (SELECT owner.id FROM organizations o JOIN memberships m ON m.tenant_id = o.id
      JOIN users owner ON owner.id = m.member_id AND owner.email_verified_at IS NOT NULL
      WHERE o.id = ? AND o.kind = 'team' AND m.role = 'owner'
      ORDER BY m.created_at, m.member_id LIMIT 1),
    (SELECT legacy.id FROM users legacy WHERE legacy.id = ?
      AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = legacy.id)))`

export function* verifiedWorkspaceRecipientStep(t: Tx, tenantId: string): TxBody<WorkspaceRecipient | undefined> {
  return yield* t.get<WorkspaceRecipient>(RECIPIENT_SQL, [tenantId, tenantId, tenantId])
}
