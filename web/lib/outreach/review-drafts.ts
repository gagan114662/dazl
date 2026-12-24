import { accessCode } from './draft-feedback.ts'

type Review = 'approve' | 'approve_copy' | 'skip'
type Row = { id: string; draft_revision?: number }
type Result = { id: string; ok: boolean; error: string }

export type BatchReviewState = { messageIds: string[]; sequencesOff: boolean }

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

// The Outreach page's opening lines: what sends without a click. With reply reading off no sequence can run (sequencesOff above,
// and the Cold sequences section says why), so they never say a sequence's later steps send on their own beside "nothing sends
// without your click" (#2037). Until the sequences read answers (null, also when it fails) they say nothing about sequences.
export function outreachIntro(o: { autopilot: boolean; sequencesOff: boolean | null }): { summary: string; detail: string } {
  const summary = o.sequencesOff === null
    ? 'Review and approve each email, then send it.'
    : o.autopilot
      ? o.sequencesOff
        ? 'Review and approve each email, then send it; only autopilot (if you turn it on) sends without a click.'
        : 'Review and approve each email, then send it; only autopilot (if you turn it on) and the later steps of a sequence you approved send without a click.'
      : o.sequencesOff
        ? 'Review and approve each email, then send it; nothing sends without your click.'
        : 'Review and approve each email, then send it; only the later steps of a sequence you approved send without a click.'
  const detail = ['Review each email, approve it, then send. Manual emails send only after your click.',
    o.autopilot ? 'If you turn on autopilot, it can send first emails on its own after you approve the first sends (its consent text is in Settings).' : '',
    o.sequencesOff === false ? 'A sequence sends its later steps only after you approve all three steps together.' : '',
    'Every email gets your name, mailing address and an unsubscribe link added automatically.'].filter(Boolean).join(' ')
  return { summary, detail }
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
      results.push({ id, ok, error: accessCode(response.status, data?.error) })
      if (!ok && ![409, 422].includes(response.status)) break
    } catch {
      results.push({ id, ok: false, error: '' })
      break
    }
  }
  return results
}
