import type Database from 'better-sqlite3'
export function retrySearchBody(db: Database.Database, tenant: string, id: string): {query: string; offer: string} | null {
  if (!/^[a-f0-9]{24}$/.test(id)) return null
  const row=db.prepare('SELECT status,error,query,offer,seller FROM scan_jobs WHERE id=? AND user_id=?').get(id,tenant) as {status:string;error:string|null;query:string|null;offer:string|null;seller:string|null}|undefined
  if (!row) return null
  if (!['done','failed'].includes(row.status)) throw new Error('still_running')
  if (['accounting_uncertain','accounting_failed'].includes(row.error ?? '')) throw new Error('uncertain_cost')
  const offer=row.offer || row.seller
  if (!row.query || !offer) throw new Error('original_offer_missing')
  return {query:row.query,offer}
}
