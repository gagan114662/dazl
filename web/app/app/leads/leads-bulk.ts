// #1038: selection and the runner behind the Leads list's bulk bar. There is no bulk endpoint. Every selected lead is
// sent through the SAME single-lead request its card sends (draft, quarantine, CRM push), one at a time, so the
// server's sign-in, role, workspace, rate-limit and lead checks run once per lead exactly as for one click.
import { requestDraft } from '../../../lib/outreach/draft-feedback.ts'

// At most this many leads per bulk action. It stays inside the tightest limit of the three routes (CRM: 20 a minute).
export const BULK_MAX = 20

export type BulkResult = { ok: boolean; text: string; stop?: boolean }
export type BulkAct = (leadId: string) => Promise<BulkResult>
export type BulkKind = 'approve' | 'reject' | 'push'
export type BulkActions = Partial<Record<BulkKind, BulkAct>>
export interface BulkOutcome { results: Record<string, BulkResult>; done: string[]; failed: string[]; notRun: string[]; stopped: string | null }

// Selection is a list of lead ids in the order they were ticked.
export const toggle = (sel: readonly string[], id: string, max = BULK_MAX): string[] =>
  sel.includes(id) ? sel.filter(x => x !== id) : sel.length >= max ? [...sel] : [...sel, id]
// Only rows still in the list stay selected, in the list's order.
export const prune = (sel: readonly string[], rowIds: readonly string[]): string[] => rowIds.filter(id => sel.includes(id))
export const selectAll = (rowIds: readonly string[], max = BULK_MAX): string[] => rowIds.slice(0, max)

const UNSURE = 'Couldn’t confirm the change. Refresh the lead before you try again.'

// One lead at a time, never more than `max`. A refusal that would repeat for every lead (signed out, view-only role,
// rate limit) stops the run, and so does `halt` (the person moved to another search or tab): the rest are reported as
// not attempted, never as done.
export async function runBulk(ids: readonly string[], act: BulkAct, opts: { max?: number; halt?: () => boolean; onStep?: (n: number, total: number) => void } = {}): Promise<BulkOutcome> {
  const all = [...new Set(ids)]
  const batch = all.slice(0, opts.max ?? BULK_MAX)
  const out: BulkOutcome = { results: {}, done: [], failed: [], notRun: all.slice(batch.length), stopped: null }
  let halted = false
  for (const [i, id] of batch.entries()) {
    halted = halted || out.stopped !== null || !!opts.halt?.()
    if (halted) { out.notRun.push(id); continue }
    opts.onStep?.(i + 1, batch.length)
    let r: BulkResult
    try { r = await act(id) } catch { r = { ok: false, text: UNSURE } }
    out.results[id] = r
    if (r.ok) out.done.push(id)
    else { out.failed.push(id); if (r.stop) out.stopped = r.text }
  }
  // rows over the cap come last in the report, after the ones a stop left out
  out.notRun = [...out.notRun.slice(all.length - batch.length), ...out.notRun.slice(0, all.length - batch.length)]
  return out
}

const WORDS: Record<BulkKind, { done: string; doing: string; tail: string }> = {
  approve: { done: 'Drafts written for', doing: 'Writing drafts:', tail: ' Nothing is sent: review each draft in Outreach first.' },
  reject: { done: 'Rejected', doing: 'Rejecting:', tail: ' Each is kept with its evidence under Rejected, where you can undo it.' },
  push: { done: 'Pushed to your CRM:', doing: 'Pushing to your CRM:', tail: '' },
}
export const bulkProgress = (kind: BulkKind, n: number, total: number) => `${WORDS[kind].doing} ${n} of ${total}…`

// The one line the bar announces. `results` may also hold leads skipped before any request (the card's own gate).
export function bulkSummary(kind: BulkKind, total: number, results: Record<string, BulkResult>, out: Pick<BulkOutcome, 'notRun' | 'stopped'>): string {
  const all = Object.values(results)
  const ok = all.filter(r => r.ok).length, failed = all.length - ok
  let line = `${WORDS[kind].done} ${ok} of ${total}.`
  if (out.stopped) line += ` Stopped: ${out.stopped}`
  const other = failed - (out.stopped ? 1 : 0)
  if (other > 0) line += ` ${other} not changed: the reason is on each row.`
  if (out.notRun.length) line += ` ${out.notRun.length} not attempted.`
  if (ok > 0) line += WORDS[kind].tail
  return line
}

// A refusal that would be the same for every remaining lead. null: this lead's own answer.
function blocked(status: number, body: { error?: unknown } | null): BulkResult | null {
  if (status === 401) return { ok: false, stop: true, text: 'Sign in again to continue.' }
  if (status === 403 && body?.error === 'forbidden') return { ok: false, stop: true, text: 'Your access to this workspace is view-only. Ask an admin to make you an operator.' }
  if (status === 403) return { ok: false, stop: true, text: 'Couldn’t confirm the change. Refresh the page and try again.' }
  if (status === 429) return { ok: false, stop: true, text: 'Too many changes at once. Wait a minute and try again.' }
  return null
}
const post = (request: typeof fetch, url: string, body: unknown) =>
  request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) })

// Approve = the card's "Write a message": POST /api/outreach makes a draft and sends nothing. The words for each
// refusal are the card's own (requestDraft).
export async function draftOne(leadId: string, request: typeof fetch = fetch): Promise<BulkResult> {
  let status = 0, body: { error?: unknown } | null = null
  const seen = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = await request(input, init)
    if (init?.method === 'POST') { status = r.status; body = await r.clone().json().catch(() => null) }
    return r
  }) as typeof fetch
  const draft = await requestDraft(leadId, false, seen)
  if (draft.id) return { ok: true, text: draft.text }
  return blocked(status, body) ?? { ok: false, text: draft.text }
}

// Reject = the card's reversible quarantine, with the same reason the card records when none is typed.
export async function rejectOne(leadId: string, reason: string, request: typeof fetch = fetch): Promise<BulkResult> {
  try {
    const r = await post(request, `/api/leads/${leadId}/quarantine`, { reason })
    const j = await r.json().catch(() => null)
    const no = blocked(r.status, j)
    if (no) return no
    if (r.status === 404) return { ok: false, text: 'This lead is no longer available. Refresh your results.' }
    if (!r.ok || j?.quarantined !== true) return { ok: false, text: UNSURE }
    return { ok: true, text: 'Rejected' }
  } catch { return { ok: false, text: UNSURE } }
}

// Push = the card's "Push to CRM": the CRM's own answer for this lead, word for word.
export async function pushOne(leadId: string, request: typeof fetch = fetch): Promise<BulkResult> {
  try {
    const r = await post(request, '/api/crm', { action: 'push', lead_id: leadId })
    const j = await r.json().catch(() => null) as { message?: unknown; error?: unknown } | null
    const no = blocked(r.status, j)
    if (no) return no
    if (r.ok) return { ok: true, text: typeof j?.message === 'string' && j.message ? j.message : 'Pushed to CRM' }
    return { ok: false, text: typeof j?.error === 'string' && j.error ? j.error : 'Push failed' }
  } catch { return { ok: false, text: 'Could not reach the server' } }
}
