import { createHash, randomBytes } from 'crypto'
import { getDb } from './db/client.ts'
import type { Db } from './db/client.ts'
import { createPersonalWorkspace, resolveMembership } from './workspaces.ts'
import type { Role } from './workspaces.ts'
import { validZone } from './account-zone.ts'
import { SEEN_EVERY_S, newPublicId } from './sessions.ts'
import { insertAccountLink, VERIFY_TTL_S } from './account-mail.ts'

// The auth schema's SQLite half and the store opener live in lib/db/sqlite-store.ts (engine code, #354).
export { migrateAuth } from './db/sqlite-store.ts'

// Sessions are stored as a SHA-256 digest; the raw token only lives in the cookie.
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export const SESSION_TTL_S = 60 * 60 * 24 * 30

const nowS = () => Math.floor(Date.now() / 1000)

// Final password sign-in commitment, serialized with recovery. Verification outside
// this lock may have used a password snapshot that recovery has since replaced.
export async function createPasswordSession(credentials: {id:string;password_hash:string;salt:string}, d?:Db, meta:{device?:string}={}):Promise<string|null>{
  return (d ?? await getDb()).tx(function*(t){
    yield* t.run('UPDATE users SET email=email WHERE id=?',[credentials.id])
    const live=yield* t.get<{password_hash:string;salt:string}>('SELECT password_hash,salt FROM users WHERE id=?',[credentials.id])
    if(!live || live.password_hash!==credentials.password_hash || live.salt!==credentials.salt)return null
    const token=randomBytes(32).toString('hex'),now=nowS()
    yield* t.run('INSERT INTO sessions (id,user_id,expires_at,public_id,last_seen_at,device,authed_at) VALUES(?,?,?,?,?,?,?)',[hashToken(token),credentials.id,now+SESSION_TTL_S,newPublicId(),now,(meta.device??'').slice(0,60)||null,now])
    return token
  })
}

// Sessions and sign-in run on the Db layer (docs/PLATFORM.md step 2). `d` defaults to the app's store. `device` is the
// coarse label from deviceLabel() (lib/sessions.ts), shown in the session list.
export async function createSession(userId: string, d?: Db, meta: { device?: string } = {}): Promise<string> {
  const token = randomBytes(32).toString('hex'), now = nowS()
  await (d ?? await getDb()).run('INSERT INTO sessions (id, user_id, expires_at, public_id, last_seen_at, device, authed_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [hashToken(token), userId, now + SESSION_TTL_S, newPublicId(), now, (meta.device ?? '').slice(0, 60) || null, now])
  return token
}

// #357: who must confirm the email before signing in or keeping a session: an account made under the requirement
// (email_confirmation_required, set only by a sign-up that could send the link) whose email is not confirmed yet. Any
// value other than 0 counts as required (fail closed for a new account); legacy rows are 0 by the column default.
// Every ownership gate on main (invitations, preview claim, lifecycle mail, email change) still keys on
// email_verified_at alone, unchanged.
export const CONFIRMED_OR_NOT_REQUIRED = '(u.email_confirmation_required = 0 OR u.email_verified_at IS NOT NULL)'
export function confirmationPending(u: { email_verified_at: unknown; email_confirmation_required: unknown }): boolean {
  return (u.email_verified_at === null || u.email_verified_at === undefined) && Number(u.email_confirmation_required) !== 0
}

// Password sign-in lookup. Unknown email -> undefined (the route still spends the same scrypt time).
export async function findPasswordUser(email: string, d?: Db): Promise<{ id: string; password_hash: string; salt: string; email_verified_at: number | null; email_confirmation_required: number } | undefined> {
  return (d ?? await getDb()).get('SELECT id, password_hash, salt, email_verified_at, email_confirmation_required FROM users WHERE email = ?', [email])
}

// #2054 follow-up: users.timezone only ever holds a real IANA zone or NULL - every write of it goes through this,
// so no caller can store junk a reader would have to distrust (lib/account-zone.ts still validates on read).
const zoneOrNull = (tz: string | null | undefined): string | null => (typeof tz === 'string' && validZone(tz) ? tz : null)

// 'exists' when the email is taken; the route must not reveal which. The account and its personal workspace are made
// together. requireConfirmation (#357): only the sign-up route sets it, and only when a confirmation link can be mailed;
// absent or false, the account signs in as on main. timezone (#2054 follow-up): the browser's IANA zone from the
// sign-up form, kept only when it is a zone Intl can use (zoneOrNull) - an invalid or absent one stores NULL and the
// sign-up never fails over it; Google and native-form sign-ups start with NULL until the Settings capture fills it.
export async function createPasswordUser(u: { id: string; email: string; name: string; business_name: string; password_hash: string; salt: string; requireConfirmation?: boolean; confirmationId?: string; timezone?: string | null }, d?: Db): Promise<'created' | 'exists'> {
  return (d ?? await getDb()).tx(function* (t) {
    const r = yield* t.run(
      'INSERT INTO users (id, email, name, business_name, password_hash, salt, email_confirmation_required, timezone) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (email) DO NOTHING',
      [u.id, u.email, u.name, u.business_name, u.password_hash, u.salt, u.requireConfirmation === true ? 1 : 0, zoneOrNull(u.timezone)])
    if (r.changes !== 1) return 'exists' as const
    yield* createPersonalWorkspace(t, u.id, u.business_name)
    if (u.requireConfirmation && u.confirmationId) yield* insertAccountLink(t, u.confirmationId, u.id, 'verify', u.email, nowS(), VERIFY_TTL_S)
    return 'created' as const
  })
}

// What the seller sells + their site, collected once on the home page. Used to aim ICP inference.
// On the Db layer (SQLite or Postgres), with the normalisation below applied on every read and write.
const SELLER_SQL = 'SELECT sells, website FROM users WHERE id = ?'
const BUYER_SQL = 'SELECT buyer_profile FROM users WHERE id = ?'
const SET_BUYER_SQL = 'UPDATE users SET buyer_profile = ? WHERE id = ?'
const NAME_SQL = 'SELECT business_name FROM users WHERE id = ?'
const SET_NAME_SQL = 'UPDATE users SET business_name = ? WHERE id = ?'
const SET_SELLER_SQL = 'UPDATE users SET sells = ?, website = ? WHERE id = ?'
type SellerRow = { sells: string | null; website: string | null } | undefined
const seller = (r: SellerRow) => ({ sells: r?.sells ?? '', website: r?.website ?? '' })
const cleanName = (name: string) => name.replace(/\s+/g, ' ').trim().slice(0, 150)
const sellerLine = (p: { sells: string; website: string }) => [p.sells, p.website].filter(Boolean).join(' - ').slice(0, 300)

export async function readSellerProfile(db: Db, userId: string): Promise<{ sells: string; website: string }> {
  return seller(await db.get<NonNullable<SellerRow>>(SELLER_SQL, [userId]))
}

// Who the seller sells to, as reviewed in onboarding: a normalized Icp stored as JSON (validated by the caller with
// normalizeIcp). Read back through normalizeIcp too, so a stored row can never return fields the profile does not allow.
export async function readBuyerProfile(db: Db, userId: string): Promise<string | null> {
  return (await db.get<{ buyer_profile: string | null }>(BUYER_SQL, [userId]))?.buyer_profile ?? null
}
export async function writeBuyerProfile(db: Db, userId: string, json: string | null): Promise<void> {
  await db.run(SET_BUYER_SQL, [json, userId])
}

export async function readBusinessName(db: Db, userId: string): Promise<string> {
  return (await db.get<{ business_name: string | null }>(NAME_SQL, [userId]))?.business_name ?? ''
}
export async function writeBusinessName(db: Db, userId: string, name: string): Promise<void> {
  await db.run(SET_NAME_SQL, [cleanName(name), userId])
}

// The seller's own list of kinds of organisation not to approach, as typed (lib/search/skip-kinds.ts). Null when none.
export async function readSkipKinds(db: Db, userId: string): Promise<string | null> {
  return (await db.get<{ skip_kinds: string | null }>('SELECT skip_kinds FROM users WHERE id = ?', [userId]))?.skip_kinds ?? null
}
export async function writeSkipKinds(db: Db, userId: string, text: string | null): Promise<void> {
  await db.run('UPDATE users SET skip_kinds = ? WHERE id = ?', [text, userId])
}

export async function readSellerLine(db: Db, userId: string): Promise<string> {
  return sellerLine(await readSellerProfile(db, userId))
}
export async function writeSellerProfile(db: Db, userId: string, sells: string, website: string): Promise<void> {
  await db.run(SET_SELLER_SQL, [sells.slice(0, 150), website.slice(0, 200), userId])
}

// The account's IANA time zone (#2054 follow-up), saved at signup or in Settings and read by lib/account-zone.ts
// for the account's own day. Null when none is saved: every caller falls back to UTC.
const ZONE_SQL = 'SELECT timezone FROM users WHERE id = ?'
const SET_ZONE_SQL = 'UPDATE users SET timezone = ? WHERE id = ?'

export async function readUserTimezone(db: Db, userId: string): Promise<string | null> {
  return zoneOrNull((await db.get<{ timezone: string | null }>(ZONE_SQL, [userId]))?.timezone)
}
export async function writeUserTimezone(db: Db, userId: string, timezone: string | null): Promise<void> {
  await db.run(SET_ZONE_SQL, [zoneOrNull(timezone), userId])
}

// The signed-in actor and the workspace they act in. actorId is the person (users.id); tenantId is the workspace every
// tenant-scoped read and write must use; role is their role there (check it with can(), lib/workspaces.ts). There is
// deliberately no plain `id`: a caller names which one it means. email is the actor's. business_name is the
// workspace's (its profile lives on the founder's users row, whose id is the workspace id). No membership in the
// session's workspace: not signed in (null). authedAt: when this session last proved who it is (lib/sessions.ts
// FRESH_AUTH_S; checked by stale() in lib/workspace-access.ts). emailVerified: the signed-in account has proved it owns
// `email` (#357; docs/design/email-ownership.md "What needs a verified email"). An account whose email is not confirmed
// yet has no working session at all (here and in hasLiveSession): the app opens only after the confirmation link.
export type SessionUser = { email: string; business_name: string; actorId: string; tenantId: string; role: Role; authedAt: number; emailVerified: boolean }

export async function getSessionUser(token: string | undefined, d?: Db): Promise<SessionUser | null> {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null
  const db = d ?? await getDb()
  const id = hashToken(token)
  const now = nowS()
  const row = await db.get<{ id: string; email: string; business_name: string; active_tenant_id: string | null; last_seen_at: number | null; authed_at: number | null; email_verified_at: number | null }>(
    `SELECT u.id, u.email, u.business_name, u.email_verified_at, s.active_tenant_id, s.last_seen_at, coalesce(s.authed_at, s.created_at, 0) AS authed_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > ? AND s.revoked_at IS NULL AND ${CONFIRMED_OR_NOT_REQUIRED}`,
    [id, now])
  if (!row) return null
  if (row.last_seen_at === null || now - Number(row.last_seen_at) >= SEEN_EVERY_S) await db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [now, id])

  const m = await resolveMembership(db, row, row.active_tenant_id)
  if (!m) {
    // The chosen workspace is gone for this member: this request fails, the next one uses their default workspace.
    if (row.active_tenant_id !== null) await db.run('UPDATE sessions SET active_tenant_id = NULL WHERE id = ? AND active_tenant_id = ?', [id, row.active_tenant_id])
    return null
  }
  const business_name = m.tenantId === row.id ? row.business_name : await readBusinessName(db, m.tenantId)
  return { email: row.email, business_name, actorId: row.id, tenantId: m.tenantId, role: m.role, authedAt: Number(row.authed_at ?? 0), emailVerified: row.email_verified_at !== null && row.email_verified_at !== undefined }

}

// Whether the cookie is a live session (signed in, not expired, not revoked): authentication only, for the page gates (proxy.ts,
// the /app layout). Which workspace a request may act in is the API's decision (getSessionUser): a member removed from
// the workspace their session chose still gets the app shell, and its first API request meant for that workspace is
// refused there, never sent to the sign-in page as if signed out.
export async function hasLiveSession(token: string | undefined, d?: Db): Promise<boolean> {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return false
  return !!(await (d ?? await getDb()).get(`SELECT 1 AS x FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ? AND s.revoked_at IS NULL AND ${CONFIRMED_OR_NOT_REQUIRED}`, [hashToken(token), nowS()]))
}

// Sign-out: the session is revoked (kept with who and when until the reaper's retention ends), not deleted.
export async function deleteSession(token: string | undefined, d?: Db): Promise<void> {
  if (!token) return
  await (d ?? await getDb()).run("UPDATE sessions SET revoked_at = ?, revoked_by = user_id, revoke_reason = 'signed_out' WHERE id = ? AND revoked_at IS NULL", [nowS(), hashToken(token)])
}

// Re-authentication on this session: it may change secrets, billing and members for another FRESH_AUTH_S.
export async function markSessionFresh(token: string, d?: Db): Promise<void> {
  await (d ?? await getDb()).run('UPDATE sessions SET authed_at = ? WHERE id = ? AND revoked_at IS NULL', [nowS(), hashToken(token)])
}

// The session a new sign-in replaces on this browser: revoked when it is this same account's, untouched otherwise.
export async function replacedSession(token: string | undefined, userId: string, d?: Db): Promise<void> {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return
  await (d ?? await getDb()).run("UPDATE sessions SET revoked_at = ?, revoked_by = user_id, revoke_reason = 'signed_out' WHERE id = ? AND user_id = ? AND revoked_at IS NULL", [nowS(), hashToken(token), userId])
}
