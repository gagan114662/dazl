type Review = 'approve' | 'approve_copy' | 'skip'
type Row = { id: string; draft_revision?: number }
type Result = { id: string; ok: boolean; error: string }

export type BatchReviewState = { messageIds: string[]; sequencesOff: boolean }

// The draft routes refuse an ended session with 401 { error: 'Not signed in' } and a role that may only view with
// 403 { error: 'forbidden' } (lib/workspace-access.ts). Neither carries a code the page can word, so both used to read
// as an unknown outcome; they are named here because the same refusal repeats for every draft until the person acts.
export function refusalCode(status: number, body: unknown): string {
  if (status === 401) return 'signed_out'
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  if (status === 403 && error === 'forbidden') return 'view_only'
  return typeof error === 'string' ? error : ''
}

// Batch review needs the message list and authoritative sequence membership. Settings only adds
// banners and the sender address; a transient settings failure must not hide already-loaded drafts.
export async function readBatchReviewState(request: typeof fetch = fetch): Promise<BatchReviewState | null> {
  try {
    const response = await request('/api/outreach/sequences')
    if (!response.ok) return null
    const data = await response.json()
    if (!Array.isArray(data?.sequences)) return null
    const messageIds = data.sequences.flatMap((row: unknown) => {
      if (!row || typeof row !== 'object' || !('message_id' in row)) return []
      const id = (row as { message_id?: unknown }).message_id
      return typeof id === 'string' ? [id] : []
    })
    const gates = Array.isArray(data.gates) ? data.gates : []
    return { messageIds, sequencesOff: gates.some((gate: unknown) =>
      !!gate && typeof gate === 'object' && (gate as { id?: unknown }).id === 'read_consent' && (gate as { ok?: unknown }).ok !== true) }
  } catch {
    return null
  }
}

// Use the same owner-scoped, revision-checked actions as a single draft. No retries
// or sends. Stop on an unknown result and reload before allowing another review.
export async function reviewDrafts(rows: readonly Row[], action: Review, current: () => boolean,
  request: typeof fetch = fetch): Promise<Result[]> {
  const results: Result[] = []
  const seen = new Set<string>()
  for (const { id, draft_revision } of rows) {
    if (!current()) break
    if (seen.has(id)) continue
    seen.add(id)
    if (!/^[a-f0-9]{24}$/.test(id) || !Number.isSafeInteger(draft_revision)) {
      results.push({ id, ok: false, error: 'draft_changed' })
      continue
    }
    try {
      const response = await request('/api/outreach/' + id, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, words_rev: draft_revision }), signal: AbortSignal.timeout(30000),
      })
      const data = await response.json()
      const ok = response.ok && data?.ok === true
      results.push({ id, ok, error: refusalCode(response.status, data) })
      if (!ok && ![409, 422].includes(response.status)) break
    } catch {
      results.push({ id, ok: false, error: '' })
      break
    }
  }
  return results
}
