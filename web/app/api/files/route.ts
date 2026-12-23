import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { denied } from '@/lib/workspace-access'
import { rateLimit } from '@/lib/rate-limit'
import { sameOriginUpload } from '@/lib/same-origin'
import { audit } from '@/lib/audit-route'
import { checkUpload, filesEnabled, listFiles, saveFile, FILE_TOO_BIG, MAX_FILE_BYTES } from '@/lib/files/store'

// GET /api/files: the workspace's own files (#2591 row 7), newest first, without their content.
// POST /api/files: one upload, the file's bytes as the body and its name URI-encoded in x-file-name.
// Both answer 404 unless DAZL_FILES_ENABLED=1 (lib/files/store.ts).
// At most MAX_FILE_BYTES + 1 bytes are read, so a body sent without a content-length cannot grow without bound.
async function readUpload(req: NextRequest): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0)
  const reader = req.body.getReader(), chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_FILE_BYTES) { await reader.cancel().catch(() => undefined); return null }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.byteLength }
  return out
}

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } })

export async function GET() {
  const user = await requireUser()
  if (!user) return answer({ error: 'Not signed in' }, 401)
  if (!filesEnabled()) return answer({ error: 'Not found' }, 404)
  return answer(await listFiles(await getDb(), user.tenantId))
}

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return answer({ error: 'Not signed in' }, 401)
  const no = denied(user, 'operate'); if (no) return no
  if (!filesEnabled()) return answer({ error: 'Not found' }, 404)
  if (!sameOriginUpload(req)) return answer({ error: 'Bad request' }, 400)
  const rl = await rateLimit(`files-upload:${user.tenantId}`, 50, 24 * 60 * 60 * 1000)
  if (!rl.ok) return answer({ error: rl.unavailable ? 'Uploads are unavailable for a moment. Try again shortly.' : 'Too many uploads today. Try again tomorrow.' }, 429, { 'retry-after': String(rl.retryAfterS) })
  // a declared size over the limit is refused before the body is read
  if (Number(req.headers.get('content-length') ?? 0) > MAX_FILE_BYTES) return answer({ error: FILE_TOO_BIG }, 413)
  let name: string
  try { name = decodeURIComponent(req.headers.get('x-file-name') ?? '') } catch { return answer({ error: 'Bad request' }, 400) }
  const bytes = await readUpload(req)
  if (!bytes) return answer({ error: FILE_TOO_BIG }, 413)
  const checked = checkUpload(name, bytes)
  if (!checked.ok) return answer({ error: checked.error }, checked.status)
  const saved = await saveFile(await getDb(), user.tenantId, { name: checked.name, kind: checked.kind, bytes })
  if (!saved.ok) return answer({ error: saved.error }, saved.status)
  await audit(user, req, { action: 'file.uploaded', resource: 'file', id: saved.file.id, summary: { kind: saved.file.kind, size: saved.file.size } })
  return answer({ file: saved.file }, 201)
}
