import { cookies } from 'next/headers'
import { connection } from 'next/server'
import { getSessionUser } from '@/lib/auth-db'
import { getDb } from '@/lib/db/client'
import { workspaceStallReasons, WORKSPACE_STALL_COPY, type StallReason } from '@/lib/ops/workspace-stalls'

// #1090: the signed-in workspace's own stalled work, above every /app page (mounted in the layout, so Home stays the
// search field alone). Nothing is rendered while nothing is stalled. Read-only and for this session's workspace only;
// a failed read shows no notice instead of breaking the page under it.
export default async function WorkspaceStalls() {
  await connection()
  let reasons: StallReason[] = []
  try {
    const token = (await cookies()).get('dazl_session')?.value
    if (!token) return null
    const db = await getDb()
    const user = await getSessionUser(token, db)
    if (!user) return null
    reasons = await workspaceStallReasons(db, user.tenantId)
  } catch { return null }
  if (!reasons.length) return null
  return (
    <aside aria-label="Workspace alerts" data-testid="workspace-stalls" className="card m-4 sm:mx-8 p-4">
      <h2 className="font-semibold">Your workspace needs attention</h2>
      <ul className="mt-2 space-y-1 text-sm">
        {reasons.map(reason => {
          const item = WORKSPACE_STALL_COPY[reason]
          return <li key={reason}>{item.text} <a className="underline underline-offset-2" href={item.href}>{item.action}</a></li>
        })}
      </ul>
    </aside>
  )
}
