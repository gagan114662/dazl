import { billingIntent, billingPage, clearBillingIntent } from '@/lib/billing-return'
import { connection, NextRequest, type NextResponse } from 'next/server'
import { createSession, getSessionUser, replacedSession, SESSION_TTL_S } from '@/lib/auth-db'
import { FRESH_AUTH_S } from '@/lib/sessions'
import { getDb } from '@/lib/db/client'
import { activateLifecycleForDb, recordLifecycleEventDb } from '@/lib/outreach/lifecycle'
import { safeNext, type GoogleLinkResult } from '@/lib/google-link'
import { homeFormPresent, SEARCH_FORM_HREF } from '@/lib/search-entry'
import { landingAfterSignIn } from '@/lib/sign-in-landing'
import { exchangeCode, linkGoogle, parseCookie, resolveUser, sameString, signInConfig, verifyIdToken } from '@/lib/auth-google'
import { clearClaimCookie, clearFromCookie, FROM_COOKIE, clearLinkNextCookie, clearOauthCookie, clearReturnCookie, LINK_NEXT_COOKIE, OAUTH_COOKIE, PREVIEW_CLAIM_COOKIE, redirectNoStore, RETURN_COOKIE, setClaimCookie, setLinkResultCookie, setSessionCookie } from '@/lib/auth-google-response'
import { isClaimToken } from '@/lib/scan/preview-claim'
import { clientIp, rateLimit } from '@/lib/rate-limit'
import { deviceLabel } from '@/lib/sessions'
import { captureError } from '@/lib/ops/errors'
import { track } from '@/lib/analytics/track'

// linkMode: this attempt was a Google link (return cookie 'link'). A failed link must not leave link mode behind, or the
// next plain Google sign-in within 10 minutes would take the link branch and never sign in (#1095). Any other return
// intent (a #416 preview claim, Settings re-auth) is kept, so a failed round trip can resume it.
// The page a link returns to (#1095): the /app page that asked (re-validated here), as it was, otherwise Settings. The
// result goes with it in a short-lived cookie the page reads once (#1319), never in the address: no "?google=taken".
function linkLanding(base: string, req: NextRequest, result: GoogleLinkResult): NextResponse {
  const next = safeNext(req.cookies.get(LINK_NEXT_COOKIE)?.value)
  // No return page (the home page's own Link Google, GetFoolish/dazl-qa#6): back to the home page form, where the search
  // was refused. Settings asks for itself and gets its Account section.
  // Where the home page site is not in front of this app there is no such form: Settings, as before.
  const home = !next && homeFormPresent()
  const res = redirectNoStore(new URL(next === '/app/settings' || (!next && !home) ? '/app/settings#account' : next ?? SEARCH_FORM_HREF, base))
  setLinkResultCookie(res, base, result, home ? '/' : '/app')
  return res
}
// A failed round trip. In link mode the signed-in user goes back to the page that asked, with the reason, never to the
// sign-in page (whose Google button answers google_email_exists for a password account: the #1095 loop); both link
// cookies are cleared. Otherwise sign-in with the error, and any other return intent (#416 preview claim) is kept.
const back = (base: string, err: string, linkMode = false, req?: NextRequest) => {
  const res = linkMode && req ? linkLanding(base, req, err === 'google_email_unverified' ? 'google_unverified' : 'failed') : redirectNoStore(new URL(`/sign-in?error=${err}`, base))
  clearOauthCookie(res, base)
  if (linkMode) { clearReturnCookie(res, base); clearLinkNextCookie(res, base) }
  return res
}

export async function GET(req: NextRequest) {
  // request time only: never prerendered with the build's configuration (lib/auth-google.ts signInConfig)
  await connection()
  const cfg = signInConfig()
  if (!cfg) return redirectNoStore(new URL('/sign-in?error=google_unavailable', process.env.PUBLIC_BASE_URL || req.url))
  const { base, clientId, clientSecret, redirectUri } = cfg
  const linkMode = req.cookies.get(RETURN_COOKIE)?.value === 'link'
  const rl = await rateLimit(`google-cb:${clientIp(req)}`, 20, 10 * 60 * 1000)
  if (!rl.ok) return back(base, rl.unavailable ? 'unavailable' : 'too_many', linkMode, req)

  const c = parseCookie(req.cookies.get(OAUTH_COOKIE)?.value)
  const q = req.nextUrl.searchParams
  const code = q.get('code') ?? '', state = q.get('state') ?? ''
  if (!c || q.get('error') || !code || !state || !sameString(state, c.state)) return back(base, 'google_failed', linkMode, req)

  const idToken = await exchangeCode(code, { clientId, clientSecret, redirectUri, verifier: c.verifier })
  if (!idToken) return back(base, 'google_failed', linkMode, req)
  const id = await verifyIdToken(idToken, { clientId, nonce: c.nonce })
  if (typeof id === 'string') return back(base, id === 'email_not_verified' ? 'google_email_unverified' : 'google_failed', linkMode, req)

  const db = await getDb()
  if (req.cookies.get(RETURN_COOKIE)?.value === 'link') {
    // Linking: only for the account signed in on this browser, signed in within the last hour; lib/auth-google.ts
    // linkGoogle checks the verified, matching email. The session is kept; no new one is made.
    const me = await getSessionUser(req.cookies.get('dazl_session')?.value, db)
    const fresh = !!me && Math.floor(Date.now() / 1000) - me.authedAt <= FRESH_AUTH_S
    const result = !me ? 'signed_out' : !fresh ? 'reauth_required' : await linkGoogle(db, me.actorId, id, req.cookies.get('dazl_session')!.value)
    // The link may have just confirmed the address (#1095): complete any pending conversion queued for it, as a Google
    // sign-in does below. Best-effort: never blocks the link.
    if (result === 'linked') { try { await activateLifecycleForDb(db, id.email) } catch (e) { captureError(e, { source: 'route', where: '/api/auth/callback/google:link-lifecycle', method: 'GET' }) } }
    if (result === 'linked') track('google_linked', me!.actorId)
    // #1095: back to the page that asked (re-validated here), with the result; otherwise Settings as before
    const res = linkLanding(base, req, result)
    clearOauthCookie(res, base)
    clearReturnCookie(res, base)
    clearLinkNextCookie(res, base)
    return res
  }
  const r = await resolveUser(db, id)
  if ('error' in r) return back(base, 'google_email_exists', linkMode, req)

  // #417: a newly created account (not a re-sign-in) is a converted prospect; stop queued acquisition work
  // for its exact, Google-verified email. Best-effort: never blocks the sign-in, failures are surfaced.
  if (r.created) { try { await recordLifecycleEventDb(db, 'signup', id.email, r.user_id) } catch (e) { captureError(e, { source: 'route', where: '/api/auth/callback/google:lifecycle', method: 'GET' }) } }
  // #1616: an account made by Google sign-in has signed up and has Google linked, in one step
  if (r.created) { track('signup', r.user_id, { method: 'google' }); track('google_linked', r.user_id) }
  // Google just proved ownership of this address (auth-google requires email_verified): complete any pending
  // conversion queued for it (e.g. an earlier unverified password signup of the same account).
  try { await activateLifecycleForDb(db, id.email) } catch (e) { captureError(e, { source: 'route', where: '/api/auth/callback/google:lifecycle-drain', method: 'GET' }) }

  // Signing in again on a browser already signed in to this same account (a re-authentication) replaces that session
  // rather than leaving it behind; another account's session in the cookie is left alone.
  await replacedSession(req.cookies.get('dazl_session')?.value, r.user_id, db)
  const ret = req.cookies.get(RETURN_COOKIE)?.value
  const session = await createSession(r.user_id, undefined, { device: deviceLabel(req.headers.get('user-agent')) })
  // GetFoolish/dazl-qa#6: the home page's form or the app (lib/search-entry.ts signInLanding)
  const home = await landingAfterSignIn(db, session, req.cookies.get(FROM_COOKIE)?.value === 'home')
  let landing: string = ret === 'settings' ? '/app/settings' : home
  if (!ret) landing = billingPage(billingIntent(req).resume) ?? home
  // #416: returning from a preview claim. A GET never consumes: the claim binds only on the confirm page's explicit
  // POST, same as the password path. The intent cookie is re-scoped so the claim route can read it there.
  let claimToken = ''
  if (ret === 'preview') claimToken = req.cookies.get(PREVIEW_CLAIM_COOKIE)?.value ?? ''
  if (ret === 'preview') landing = isClaimToken(claimToken) ? '/preview/claim' : home // lost intent cookie: safe landing, the link still works
  const res = redirectNoStore(new URL(landing, base))
  setSessionCookie(res, session, SESSION_TTL_S)
  clearOauthCookie(res, base)
  clearFromCookie(res, base)
  clearReturnCookie(res, base)
  if (ret === 'preview' && isClaimToken(claimToken)) setClaimCookie(res, claimToken)
  else clearClaimCookie(res)
  return clearBillingIntent(req, res)
}
