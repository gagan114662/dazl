import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { sameOriginJson } from '@/lib/same-origin'
import { denied } from '@/lib/workspace-access'
import { audit } from '@/lib/audit-route'
import { forgetRejection, forgetReply, hermesMemoryEnabled, readSearchMemory } from '@/lib/hermes/memory'

// #2591 row 2: what dazl remembers for this workspace's next search (lib/hermes/memory.ts), and Forget for one item.
// It answers 404 while DAZL_HERMES_MEMORY is off. A member whose role may not change settings is refused with 403 first,
// as on every route (test/helpers/tenant-route-roles-runtime.mts).
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  if (!hermesMemoryEnabled()) return notFound()
  return NextResponse.json(await readSearchMemory(await getDb(), user.tenantId))
}

export async function DELETE(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'configure'); if (no) return no
  if (!hermesMemoryEnabled()) return notFound()
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const body = await req.json().catch(() => null) as { kind?: unknown; id?: unknown; key?: unknown } | null
  const db = await getDb()
  let forgotten: boolean
  if (body?.kind === 'rejection' && typeof body.id === 'string' && body.id) forgotten = await forgetRejection(db, user.tenantId, body.id)
  else if (body?.kind === 'reply' && typeof body.key === 'string' && body.key) forgotten = await forgetReply(db, user.tenantId, body.key)
  else return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  if (!forgotten) return notFound()
  await audit(user, req, { action: 'settings.changed', resource: 'search_memory', summary: { forgot: body.kind } })
  return NextResponse.json({ forgotten: true })
}
