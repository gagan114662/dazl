import { SEARCH_WORKSPACE_HEADER } from '@/lib/search-entry'
import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { readBusinessName, readBuyerProfile, readSellerProfile, readSkipKinds, readUserTimezone, writeBusinessName, writeBuyerProfile, writeSellerProfile, writeSkipKinds, writeUserTimezone } from '@/lib/auth-db'
import { cleanSkipKinds } from '@/lib/search/skip-kinds'
import { validZone } from '@/lib/account-zone'
import { offerLine } from '@/lib/offer-line'
import { getDb } from '@/lib/db/client'
import type { Db } from '@/lib/db/client'
import { normalizeIcp } from '@/lib/scan/icp'
import { newPlayOffer } from '@/lib/scan/play-offer'
import { rateLimit } from '@/lib/rate-limit'
import { denied } from '@/lib/workspace-access'
import { audit } from '@/lib/audit-route'

// The stored buyer profile, re-normalized on the way out (null when none is saved or it no longer validates).
async function buyer(db: Db, userId: string) {
  const raw = await readBuyerProfile(db, userId)
  if (!raw) return null
  try { return normalizeIcp(JSON.parse(raw)) } catch { return null }
}

export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const db = await getDb()
  // new_play_offer: what a new play starts from (lib/scan/play-offer.ts newPlayOffer), for the review step's conflict check
  const seller = await readSellerProfile(db, user.tenantId)
  return NextResponse.json({ ...seller, workspace_id: user.tenantId, business_name: await readBusinessName(db, user.tenantId), buyer: await buyer(db, user.tenantId), new_play_offer: await newPlayOffer(db, user.tenantId, seller.sells), timezone: await readUserTimezone(db, user.tenantId), skip_kinds: await readSkipKinds(db, user.tenantId) ?? '' })
}

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'configure'); if (no) return no
  const workspace = req.headers.get(SEARCH_WORKSPACE_HEADER)
  if (workspace !== null && workspace !== user.tenantId) return NextResponse.json({ error: 'workspace_changed' }, { status: 409 })
  if (!(await rateLimit(`profile:${user.tenantId}`, 20, 60_000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  const body = await req.json().catch(() => null)
  const db = await getDb()
  const cur = await readSellerProfile(db, user.tenantId)
  // Fields the caller omits keep their stored value (a name-only save must not wipe sells/website).
  const sells = typeof body?.sells === 'string' ? offerLine(body.sells) : cur.sells
  const website = typeof body?.website === 'string' ? body.website.trim().slice(0, 200) : cur.website
  // Optional buyer profile (who they sell to). Omitted keeps the stored one, null clears it, anything else must pass the
  // same normalizeIcp validation a scan profile does - an invalid one is refused, never silently stored or dropped.
  let buyerJson: string | null | undefined
  if (body && typeof body === 'object' && 'buyer' in body) {
    if (body.buyer === null) buyerJson = null
    else {
      const icp = normalizeIcp(body.buyer)
      if (!icp) return NextResponse.json({ error: 'The buyer profile needs a description of who buys' }, { status: 400 })
      buyerJson = JSON.stringify(icp)
    }
  }
  // Optional account time zone (#2054 follow-up): the account's own day for caps and reset times. Omitted keeps the
  // stored one, null clears it back to the UTC fallback, anything else must be a zone Intl can use - an invalid one
  // is refused here, before any write, never silently stored or dropped (the buyer-profile rule above).
  let timezone: string | null | undefined
  if (body && typeof body === 'object' && 'timezone' in body) {
    if (body.timezone === null) timezone = null
    else if (typeof body.timezone === 'string' && validZone(body.timezone)) timezone = body.timezone
    else return NextResponse.json({ error: 'Enter a valid time zone' }, { status: 400 })
  }
  // Optional "don't approach" list: omitted keeps the stored one, null or blank clears it, text over the limit is refused.
  let skip: string | null | undefined
  if (body && typeof body === 'object' && 'skip_kinds' in body) {
    skip = cleanSkipKinds(body.skip_kinds)
    if (skip === undefined) return NextResponse.json({ error: 'Keep the list of who not to approach under 600 characters' }, { status: 400 })
  }
  if (website && !/^https:\/\/[\w.-]+\.[a-z]{2,}([/?#]\S*)?$/i.test(website)) return NextResponse.json({ error: 'Website must be a full https URL, like https://acme.com' }, { status: 400 })
  await writeSellerProfile(db, user.tenantId, sells, website)
  if (buyerJson !== undefined) await writeBuyerProfile(db, user.tenantId, buyerJson)
  if (timezone !== undefined) await writeUserTimezone(db, user.tenantId, timezone)
  if (skip !== undefined) await writeSkipKinds(db, user.tenantId, skip)
  // Optional: the name used in drafts. Only changed when the caller sends it; blank clears it (drafts then refuse).
  if (typeof body?.business_name === 'string') await writeBusinessName(db, user.tenantId, body.business_name)
  // which parts changed, never their text
  await audit(user, req, { action: 'settings.changed', resource: 'profile', summary: { buyer: buyerJson !== undefined, business_name: typeof body?.business_name === 'string', timezone: timezone !== undefined, skip_kinds: skip !== undefined } })
  // Return the canonical stored values so the page never shows text the server did not keep.
  return NextResponse.json({ ok: true, ...await readSellerProfile(db, user.tenantId), business_name: await readBusinessName(db, user.tenantId), buyer: await buyer(db, user.tenantId), timezone: await readUserTimezone(db, user.tenantId), skip_kinds: await readSkipKinds(db, user.tenantId) ?? '' })
}
