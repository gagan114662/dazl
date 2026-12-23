import { MAX_QUERY } from './icp.ts'
import { effectiveOffer } from './play-offer-text.ts'
import { asDb, type DbLike } from '../db/client.ts'

// "Try again" runs the same search: the original request and offer, and with them the buyer profile and the spending controls
// the original was started with. Those two were once left behind, so a retried search could look for other buyers than the
// first one did, or spend on steps the person had switched off.
type Controls = { paid_fallback?: false; credit_enrichment?: false; judge?: false; max_usd?: number }
export type RetryBody = { query: string; offer?: string; icp?: Record<string, unknown>; budget?: Controls }
type Row = { status: string; error: string | null; query: string | null; offer: string | null; seller: string | null; icp?: string | null; run_budget?: string | null }

// The offer a search ran with: the one reviewed for it, else the offer part of the business profile line recorded beside
// it, without its website (play-offer-text.ts effectiveOffer, with no current profile to fall back on), read against the
// request being sent. A line that was cut short, or a request that names another offer than that line, gives none.
// POST /api/scan stores an offer it is sent as reviewed for the request, so only one the search ran with is sent, never
// the workspace's current offer. A search with none (a scheduled watch run whose offer was never confirmed for its
// request, a search from before searches kept an offer) is sent without one: POST /api/scan then gives it the offer a new
// search with the same request gets, or refuses with offer_conflict when there is none to give.
function savedOffer(offer: string | null, seller: string | null, query: string): string | null {
  if (offer) return offer
  const recorded = effectiveOffer({ seller, query }, null)
  return recorded.source === 'recorded' ? recorded.offer : null
}

const object = (text: string | null | undefined): Record<string, unknown> | null => {
  if (!text) return null
  try { const v = JSON.parse(text); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null } catch { return null }
}
// Only the controls a person can set, each in the one form a new search accepts (lib/scan/run-budget.ts normalizeScanBudget):
// a step can only be switched off, a ceiling must be a positive number. dazl's own marks on a stored budget, and the mode a
// first search runs in (the service sets that itself), are not sent back.
function controls(stored: Record<string, unknown> | null): Controls | null {
  if (!stored) return null
  const out: Controls = {}
  for (const k of ['paid_fallback', 'credit_enrichment', 'judge'] as const) if (stored[k] === false) out[k] = false
  if (typeof stored.max_usd === 'number' && Number.isFinite(stored.max_usd) && stored.max_usd > 0) out.max_usd = stored.max_usd
  return Object.keys(out).length ? out : null
}

// Only the server-created Request instance has this identity. A client cannot
// mark an ordinary search as a replay with a header, payload or key prefix.
const historicalRequests = new WeakSet<Request>()
export function historicalSearch<T extends Request>(req: T): T {
  historicalRequests.add(req)
  return req
}
export const isHistoricalSearch = (req: Request) => historicalRequests.has(req)

export async function retrySearchBody(d: DbLike, tenant: string, id: string, revision?: unknown): Promise<RetryBody | null> {
  if (!/^[a-f0-9]{24}$/.test(id)) return null
  const db = asDb(d)
  let row: Row | undefined
  try { row = await db.get<Row>('SELECT status,error,query,offer,seller,icp,run_budget FROM scan_jobs WHERE id=? AND user_id=?', [id, tenant]) }
  catch (e) {
    // Only a legacy SQLite store missing BOTH fields may omit them.
    // A partial schema or a transient read error must not widen a retry.
    const unavailable = new Error('original_controls_unavailable')
    if (db.kind !== 'sqlite' || !(e instanceof Error) || !/^no such column: (icp|run_budget)$/i.test(e.message)) throw unavailable
    const columns = await db.all<{name:string}>('PRAGMA table_info(scan_jobs)').catch(() => { throw unavailable })
    if (!columns.length || columns.some(c => ['icp','run_budget'].includes(c.name.toLowerCase()))) throw unavailable
    row = await db.get<Row>('SELECT status,error,query,offer,seller FROM scan_jobs WHERE id=? AND user_id=?', [id, tenant]).catch(() => { throw unavailable })
  }
  if (!row) return null
  if (!['done', 'failed'].includes(row.status)) throw new Error('still_running')
  if (row.error === 'discovery_save_failed') throw new Error('discovery_save_failed')
  if (!row.query) throw new Error('original_request_missing')
  // Only the wording can be changed here. A revision is a new, typed
  // request, never a reviewed target or a website approval.
  let query = row.query
  if (revision !== undefined || row.error === 'buyer_intent_unresolved') {
    if (row.status !== 'failed' || row.error !== 'buyer_intent_unresolved' || typeof revision !== 'string') throw new Error('invalid_revision')
    query = revision.trim()
    if (query.length < 3 || query.length > MAX_QUERY || query === row.query.trim()) throw new Error('invalid_revision')
  }
  const offer = savedOffer(row.offer, row.seller, query)
  const icp = object(row.icp), stored = object(row.run_budget), budget = controls(stored)
  if ((row.icp != null && !icp) || (row.run_budget != null && !stored)) throw new Error('original_controls_unavailable')
  for (const key of ['max_usd','credit_enrichment','paid_fallback','judge'] as const) {
    if (stored && key in stored && stored[key] !== budget?.[key]) throw new Error('original_controls_unavailable')
  }
  return { query, ...(offer ? { offer } : {}), ...(icp ? { icp } : {}), ...(budget ? { budget } : {}) }
}
