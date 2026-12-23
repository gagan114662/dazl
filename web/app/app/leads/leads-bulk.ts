// #1038: selection and the runner behind the Leads list's bulk bar. There is no bulk endpoint. Every selected lead is
// sent through the SAME single-lead request its card sends (quarantine, CRM push), one at a time, so the server's
// sign-in, role, workspace, rate-limit and lead checks run once per lead exactly as for one click. There is no bulk
// approve: a draft is made from the lead's own card, beside its proof (owner decision 2026-12-12).

// At most this many leads per bulk action. It stays inside the tightest limit of the three routes (CRM: 20 a minute).
export const BULK_MAX = 20

// state says what is known: done, already (the CRM had it: nothing was sent), failed (nothing changed) or unknown (the
// change may or may not have happened: the person has to look before trying again).
export type BulkResult = { ok: boolean; text: string; stop?: boolean; state?: 'done' | 'already' | 'failed' | 'unknown'; kind?: BulkKind }
export type BulkAct = (leadId: string, reason?: string) => Promise<BulkResult>
export type BulkKind = 'reject' | 'push'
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
    try { r = await act(id) } catch { r = { ok: false, state: 'unknown', text: UNSURE } }
    out.results[id] = r
    if (r.ok) out.done.push(id)
    else { out.failed.push(id); if (r.stop) out.stopped = r.text }
  }
  // rows over the cap come last in the report, after the ones a stop left out
  out.notRun = [...out.notRun.slice(all.length - batch.length), ...out.notRun.slice(0, all.length - batch.length)]
  return out
}

const WORDS: Record<BulkKind, { done: string; doing: string; tail: string }> = {
  reject: { done: 'Rejected', doing: 'Rejecting:', tail: ' Each is kept with its evidence under Rejected, where you can undo it.' },
  push: { done: 'Pushed to your CRM:', doing: 'Pushing to your CRM:', tail: '' },
}
export const bulkProgress = (kind: BulkKind, n: number, total: number) => `${WORDS[kind].doing} ${n} of ${total}…`

// The one line the bar announces.
export function bulkSummary(kind: BulkKind, total: number, results: Record<string, BulkResult>, out: Pick<BulkOutcome, 'notRun' | 'stopped'>): string {
  const all = Object.values(results)
  const already = all.filter(r => r.ok && r.state === 'already').length
  const ok = all.filter(r => r.ok).length - already
  const unknown = all.filter(r => !r.ok && r.state === 'unknown').length
  let line = `${WORDS[kind].done} ${ok} of ${total}.`
  if (already) line += ` ${already} already in your CRM.`
  if (unknown) line += kind === 'push' ? ` ${unknown} with an unknown result: check your CRM before pushing again.` : ` ${unknown} with an unknown result: refresh the list to check.`
  if (out.stopped) line += ` Stopped: ${out.stopped}`
  const other = all.length - ok - already - unknown - (out.stopped ? 1 : 0)
  if (other > 0) line += ` ${other} not changed: the reason is under each row.`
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

// Use the card’s quarantine reason and, for a preset, its structured feedback reason.
export async function rejectOne(leadId: string, reason: string, request: typeof fetch = fetch, feedbackReason?: string): Promise<BulkResult> {
  try {
    const r = await post(request, `/api/leads/${leadId}/quarantine`, feedbackReason ? { reason, feedback_reason: feedbackReason } : { reason })
    const j = await r.json().catch(() => null)
    const no = blocked(r.status, j)
    if (no) return no
    if (r.status === 400 && feedbackReason) return { ok: false, text: 'That reason doesn’t match this lead. Choose another reason.' }
    if (r.status === 404) return { ok: false, text: 'This lead is no longer available. Refresh your results.' }
    if (!r.ok || j?.quarantined !== true) return { ok: false, state: 'unknown', text: UNSURE }
    return { ok: true, state: 'done', text: 'Rejected' }
  } catch { return { ok: false, state: 'unknown', text: UNSURE } }
}

// Push = the card's "Push to CRM": the CRM's own answer for this lead. Three answers are kept apart from a plain
// failure, because the record may exist: an unknown outcome, a push still on its way, and no readable answer at all.
// "Already in your CRM" sent nothing, so it is not a push either.
const CHECK_CRM = ' Check your CRM for this contact before pushing it again.'
export async function pushOne(leadId: string, request: typeof fetch = fetch): Promise<BulkResult> {
  const unknown = (text: string): BulkResult => ({ ok: false, state: 'unknown', text: 'Result unknown. ' + text + (/check your crm/i.test(text) ? '' : CHECK_CRM) })
  try {
    const r = await post(request, '/api/crm', { action: 'push', lead_id: leadId })
    const j = await r.json().catch(() => null) as { message?: unknown; error?: unknown; outcome?: unknown; already?: unknown } | null
    const no = blocked(r.status, j)
    if (no) return no
    const said = (v: unknown, fallback: string) => typeof v === 'string' && v ? v : fallback
    if (r.ok) return j?.already === true ? { ok: true, state: 'already', text: said(j.message, 'Already in your CRM') } : { ok: true, state: 'done', text: said(j?.message, 'Pushed to CRM') }
    if (j?.outcome === 'unknown' || j?.outcome === 'in_progress') return unknown(said(j.error, 'The push may have reached your CRM.'))
    // a server error that names no outcome is not proof that nothing was created
    if (r.status >= 500 && j?.outcome !== 'failed') return unknown('The server did not say how the push ended.')
    return { ok: false, state: 'failed', text: said(j?.error, 'Push failed') }
  } catch { return unknown('No answer came back, so the push may have reached your CRM.') }
}

// What a row says under itself after a bulk action.
export const rowResultText = (r: BulkResult): string => r.ok || r.state === 'unknown' ? r.text : 'Not changed: ' + r.text

// One cancellable run at a time. The bar cancels it when it unmounts or its search or tab changes, so nothing more is
// sent for rows the person can no longer see; the request already on its way finishes and is reported.
export function bulkRunner() {
  let live: { cancelled: boolean } | null = null
  return {
    busy: () => live !== null,
    cancel: () => { if (live) live.cancelled = true },
    async run(ids: readonly string[], act: BulkAct, opts: { max?: number; onStep?: (n: number, total: number) => void } = {}): Promise<(BulkOutcome & { cancelled: boolean }) | null> {
      if (live) return null
      const mine = live = { cancelled: false }
      try { return { ...await runBulk(ids, act, { ...opts, halt: () => mine.cancelled }), cancelled: mine.cancelled } } finally { live = null }
    },
  }
}

// The list keeps ticks, the last result line and row results per search and tab. A finished run writes only to the
// view it started in: ticks made meanwhile in another tab are left alone.
export interface BulkView { picked: string[]; note: string; results: Record<string, BulkResult> }
export const NO_BULK_VIEW: BulkView = { picked: [], note: '', results: {} }
export const afterBulk = (views: Record<string, BulkView>, scope: string, results: Record<string, BulkResult>, note: string): Record<string, BulkView> =>
  ({ ...views, [scope]: { note, results, picked: (views[scope]?.picked ?? []).filter(id => !results[id]?.ok) } })
