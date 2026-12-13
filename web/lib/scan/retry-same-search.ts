import type Database from 'better-sqlite3'

// "Try again" runs the same search: the original request and offer, and with them the buyer profile and the spending controls
// the original was started with. Those two were once left behind, so a retried search could look for other buyers than the
// first one did, or spend on steps the person had switched off.
type Controls = { paid_fallback?: false; credit_enrichment?: false; judge?: false; max_usd?: number }
export type RetryBody = { query: string; offer: string; icp?: Record<string, unknown>; budget?: Controls }
type Row = { status: string; error: string | null; query: string | null; offer: string | null; seller: string | null; icp?: string | null; run_budget?: string | null }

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

export function retrySearchBody(db: Database.Database, tenant: string, id: string): RetryBody | null {
  if (!/^[a-f0-9]{24}$/.test(id)) return null
  let row: Row | undefined
  try { row = db.prepare('SELECT status,error,query,offer,seller,icp,run_budget FROM scan_jobs WHERE id=? AND user_id=?').get(id, tenant) as Row | undefined }
  catch { row = db.prepare('SELECT status,error,query,offer,seller FROM scan_jobs WHERE id=? AND user_id=?').get(id, tenant) as Row | undefined }
  if (!row) return null
  if (!['done', 'failed'].includes(row.status)) throw new Error('still_running')
  if (['accounting_uncertain', 'accounting_failed'].includes(row.error ?? '')) throw new Error('uncertain_cost')
  const offer = row.offer || row.seller
  if (!row.query || !offer) throw new Error('original_offer_missing')
  const icp = object(row.icp), budget = controls(object(row.run_budget))
  return { query: row.query, offer, ...(icp ? { icp } : {}), ...(budget ? { budget } : {}) }
}
