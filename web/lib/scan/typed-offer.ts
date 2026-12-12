// "What you sell", typed with a search, is the business profile's line too: the next search and "What dazl understands"
// read the profile, so a search that states a new offer saves it there. Only the line changes; the website stays.
import type { Db } from '../db/client.ts'
import { readSellerProfile, writeSellerProfile } from '../auth-db.ts'

type Store = { read: (db: Db, tenantId: string) => Promise<{ sells: string; website: string }>; write: (db: Db, tenantId: string, sells: string, website: string) => Promise<void> }
export async function saveTypedOffer(db: Db, tenantId: string, offer: string, store: Store = { read: readSellerProfile, write: writeSellerProfile }): Promise<boolean> {
  const sells = offer.replace(/\s+/g, ' ').trim().slice(0, 150).trim()
  if (sells.length < 3) return false
  const cur = await store.read(db, tenantId)
  if (cur.sells === sells) return false
  await store.write(db, tenantId, sells, cur.website)
  return true
}
