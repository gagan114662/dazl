import { NextResponse } from 'next/server'
import { cookieDomain } from './auth-google.ts'
import { GOOGLE_LINK_RESULT_COOKIE, type GoogleLinkResult } from './google-link.ts'

// Responses of the Google sign-in routes. Each one depends on the request and on runtime configuration and may carry
// a one-time cookie, so none may be cached by the browser, a proxy or the framework.
export const OAUTH_COOKIE = 'dazl_oauth'
const cookieOpts = (base: string, maxAge: number, path: string) =>
  ({ httpOnly: true, secure: true, sameSite: 'lax' as const, maxAge, path, ...(cookieDomain(base) ? { domain: cookieDomain(base) } : {}) })

export function redirectNoStore(url: string | URL): NextResponse {
  const res = NextResponse.redirect(url)
  res.headers.set('cache-control', 'no-store, max-age=0')
  return res
}
// the one-time state cookie, readable only by the sign-in routes
export const setOauthCookie = (res: NextResponse, base: string, value: string) => res.cookies.set(OAUTH_COOKIE, value, cookieOpts(base, 600, '/api/auth'))
// cleared with the attributes it was set with, so the browser drops that same cookie
export const clearOauthCookie = (res: NextResponse, base: string) => res.cookies.set(OAUTH_COOKIE, '', cookieOpts(base, 0, '/api/auth'))
// #1686: host-only, like a password sign-in (app/api/auth/signin/route.ts), so the two can only replace one another. The sign-in
// finishes on PUBLIC_BASE_URL's host and pages on www are sent there (lib/canonical-host.ts), so the session needs no parent domain.
export const setSessionCookie = (res: NextResponse, value: string, maxAge: number) => res.cookies.set('dazl_session', value, { httpOnly: true, secure: true, sameSite: 'lax', maxAge, path: '/' })
// What the callback does after Google: 'settings' (a re-authentication started there: sign in, land back there) or
// 'link' (add this Google identity to the signed-in account). Only these two values are honoured.
export const RETURN_COOKIE = 'dazl_return'
export const setReturnCookie = (res: NextResponse, base: string, value: 'settings' | 'link' | 'preview' = 'settings') => res.cookies.set(RETURN_COOKIE, value, cookieOpts(base, 600, '/api/auth'))
export const clearReturnCookie = (res: NextResponse, base: string) => res.cookies.set(RETURN_COOKIE, '', cookieOpts(base, 0, '/api/auth'))
// #1095: the app page a Google link was started from (lib/google-link.ts safeNext validates it on write and on read).
// GetFoolish/dazl-qa#6: a sign-in the home page sent over (?from=home on the start route) lands back on its form. Only
// the fixed word is stored; ten minutes, readable only by the sign-in routes.
export const FROM_COOKIE = 'dazl_from'
export const setFromCookie = (res: NextResponse, base: string) => res.cookies.set(FROM_COOKIE, 'home', cookieOpts(base, 600, '/api/auth'))
export const clearFromCookie = (res: NextResponse, base: string) => res.cookies.set(FROM_COOKIE, '', cookieOpts(base, 0, '/api/auth'))
export const LINK_NEXT_COOKIE = 'dazl_link_next'
export const setLinkNextCookie = (res: NextResponse, base: string, value: string) => res.cookies.set(LINK_NEXT_COOKIE, value, cookieOpts(base, 600, '/api/auth'))
export const clearLinkNextCookie = (res: NextResponse, base: string) => res.cookies.set(LINK_NEXT_COOKIE, '', cookieOpts(base, 0, '/api/auth'))
// #1319: the result of a Google link, for the page it returns to (lib/google-link.ts GOOGLE_LINK_RESULT_COOKIE), never in
// the address. Readable by that page's script (it shows the message, then clears it), so not HttpOnly; it holds only one
// of the fixed GOOGLE_LINK_RESULTS words, nothing private. Two minutes, /app pages only; '/' when the link returns to the
// home page form (GetFoolish/dazl-qa#6), which is the page that has to read it.
export const setLinkResultCookie = (res: NextResponse, base: string, result: GoogleLinkResult, path: '/app' | '/' = '/app') =>
  res.cookies.set(GOOGLE_LINK_RESULT_COOKIE, result, { ...cookieOpts(base, 120, path), httpOnly: false })
// The preview claim being continued through sign-in (#416): the claim token itself, host-only, short-lived. Path '/'
// because both the Google callback and the claim route must read it; it carries no PII and is already a public-page URL.
// Set only from a validated preview row (app/api/preview/[token]/google); every reader re-verifies it before any use.
export const PREVIEW_CLAIM_COOKIE = 'dazl_claim'
const hostOnly = (maxAge: number, path: string) => ({ httpOnly: true, secure: true, sameSite: 'lax' as const, maxAge, path })
export const setClaimCookie = (res: NextResponse, value: string) => res.cookies.set(PREVIEW_CLAIM_COOKIE, value, hostOnly(3600, '/'))
export const clearClaimCookie = (res: NextResponse) => res.cookies.set(PREVIEW_CLAIM_COOKIE, '', hostOnly(0, '/'))
