import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { denied } from '@/lib/workspace-access'
import { sameOriginJson } from '@/lib/same-origin'
import { audit } from '@/lib/audit-route'
import { deleteFile, downloadHeaders, filesEnabled, readFile } from '@/lib/files/store'

// GET /api/files/<id>: download one of the workspace's own files (#2591 row 7). DELETE removes it. Another workspace's
// file is not found, the same as one that never existed. Both answer 404 unless DAZL_FILES_ENABLED=1.
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404, headers: { 'cache-control': 'no-store' } })
const ID = /^[a-f0-9]{24}$/

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'export'); if (no) return no
  if (!filesEnabled()) return notFound()
  const { id } = await params
  if (!ID.test(id)) return notFound()
  const found = await readFile(await getDb(), user.tenantId, id)
  if (!found) return notFound()
  await audit(user, req, { action: 'export.file', resource: 'file', id, summary: { kind: found.file.kind, size: found.file.size } })
  return new NextResponse(new Uint8Array(found.bytes), { headers: { ...downloadHeaders(found.file), 'content-length': String(found.bytes.length) } })
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!filesEnabled()) return notFound()
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const { id } = await params
  if (!ID.test(id)) return notFound()
  const gone = await deleteFile(await getDb(), user.tenantId, id)
  if (!gone) return notFound()
  await audit(user, req, { action: 'data.deleted', resource: 'file', id, summary: { kind: gone.kind, size: gone.size } })
  return NextResponse.json({ ok: true }, { headers: { 'cache-control': 'no-store' } })
}
