// "What you sell", typed with a search, is the business profile's line too: the next search and "What dazl understands"
// read the profile, so a search that states a new offer saves it there. Only the line changes; the website stays.
import type { Db } from '../db/client.ts'
import { readSellerProfile, writeBuyerProfile, writeSellerProfile } from '../auth-db.ts'
import { normalizeIcp } from './icp.ts'

type Store = { read: (db: Db, tenantId: string) => Promise<{ sells: string; website: string }>; write: (db: Db, tenantId: string, sells: string, website: string) => Promise<void> }
export async function saveTypedOffer(db: Db, tenantId: string, offer: string, store: Store = { read: readSellerProfile, write: writeSellerProfile }): Promise<boolean> {
  const sells = cleanOffer(offer)
  if (sells.length < 3) return false
  const cur = await store.read(db, tenantId)
  if (cur.sells === sells) return false
  await store.write(db, tenantId, sells, cur.website)
  return true
}

// "Who buys" follows what the business sells: the buyer types, roles and place the search itself worked out for this offer
// replace an older description written for a different one. No extra model request: it is the plan the search already made.
export const cleanOffer = (offer: string): string => offer.replace(/\s+/g, ' ').trim().slice(0, 150).trim()
export interface SearchBuyers { buyer_types: string[]; buyer_contacts: string[]; location: string }
export function buyersFromPlan(plan: SearchBuyers) {
  const list = (v: unknown) => [...new Set((Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string').map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean))]
  const types = list(plan.buyer_types), roles = list(plan.buyer_contacts)
  if (!types.length) return null
  const place = typeof plan.location === 'string' ? plan.location.replace(/\s+/g, ' ').trim() : ''
  return normalizeIcp({ summary: types.slice(0, 4).join('; '), who: roles.slice(0, 6), industries: types.slice(0, 6), where: place ? [place] : [], sizes: [], signals: [], exclude: [] })
}
type BuyerStore = { read: (db: Db, tenantId: string) => Promise<{ sells: string; website: string }>; write: (db: Db, tenantId: string, json: string | null) => Promise<void> }
// Only for a search whose offer is the profile's own line (the one saveTypedOffer just saved): a search run for some
// other offer never rewrites the profile's buyers.
export async function saveSearchBuyers(db: Db, tenantId: string, offer: string | null, plan: SearchBuyers, store: BuyerStore = { read: readSellerProfile, write: writeBuyerProfile }): Promise<boolean> {
  const buyers = buyersFromPlan(plan)
  if (!buyers || !offer || (await store.read(db, tenantId)).sells !== cleanOffer(offer)) return false
  await store.write(db, tenantId, JSON.stringify(buyers))
  return true
}
