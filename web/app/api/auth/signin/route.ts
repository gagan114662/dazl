import { NextRequest, NextResponse } from 'next/server'
import { landingAfterSignIn } from '@/lib/sign-in-landing'
import { scryptSync, timingSafeEqual } from 'crypto'
import { cookies } from 'next/headers'
import { confirmationPending, createPasswordSession, findPasswordUser, SESSION_TTL_S } from '@/lib/auth-db'
import { validateEmail } from '@/lib/validate'
import { sameOriginJson } from '@/lib/same-origin'
import { clientIp, rateLimit, UNAVAILABLE_RETRY_S } from '@/lib/rate-limit'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { deviceLabel } from '@/lib/sessions'
import { getDb } from '@/lib/db/client'
import { activateLifecycleForDb } from '@/lib/outreach/lifecycle'
import { PREVIEW_CLAIM_COOKIE } from '@/lib/auth-google-response'
import { isClaimToken } from '@/lib/scan/preview-claim'
import { sendVerification } from '@/lib/email-ownership'
import { systemMailAvailable } from '@/lib/system-mail'

// Fixed dummy salt/hash so unknown emails cost the same time as known ones.
const DUMMY_SALT = '00000000000000000000000000000000'

export async function POST(req: NextRequest) {
  // #1095: a cross-site page must not sign this browser in to another account (login CSRF: with Link Google that
  // account could then take the victim's Google identity). The form posts JSON from this origin.
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  try {
    const body = await req.json().catch(() => null)
    const email = validateEmail(body?.email)
    const password = typeof body?.password === 'string' ? body.password : ''
    const ip = (await rateLimit(`signin-ip:${clientIp(req)}`, 20, 15 * 60 * 1000))
    const acct = (await rateLimit(`signin-acct:${email ?? 'invalid'}`, 8, 15 * 60 * 1000))
    // the shared limit could not be checked: refused, never a fresh per-process allowance (lib/rate-limit.ts)
    if (ip.unavailable || acct.unavailable) return NextResponse.json({ error: 'Sign-in is briefly unavailable. Try again in a moment.', code: 'limits_unavailable' }, { status: 503, headers: { 'Retry-After': String(UNAVAILABLE_RETRY_S) } })
    if (!ip.ok || !acct.ok) {
      const retry = Math.max(ip.retryAfterS, acct.retryAfterS)
      return NextResponse.json({ error: 'Too many attempts. Try again later.' }, { status: 429, headers: { 'Retry-After': String(retry) } })
    }
    const fail = () => NextResponse.json({ error: 'Invalid email or password' }, { status: 401 })
    if (!email || !password || password.length > 200) return fail()

    const user = await findPasswordUser(email)
    const computed = scryptSync(password, user?.salt ?? DUMMY_SALT, 64)
    const stored = Buffer.from(user?.password_hash ?? '0'.repeat(128), 'hex')
    if (!user || !timingSafeEqual(computed, stored)) return fail()
    // #357: an account made under the confirmation requirement opens the app only once its owner confirmed its email;
    // every other account signs in as on main (confirmationPending, lib/auth-db.ts). Only the right password gets this
    // answer, so it says nothing about the address to anyone else. Each try sends a fresh link (capped per account).
    if (confirmationPending(user)) {
      if (!systemMailAvailable()) return NextResponse.json({ error: 'Confirm your email first. We cannot email you a new link right now; try again later.', code: 'email_unverified' }, { status: 403 })
      const again = await rateLimit(`verify-send:${user.id}`, 3, 60 * 60 * 1000)
      const sent = again.ok ? await sendVerification(await getDb(), user.id).catch(e => { captureError(e, { source: 'route', where: '/api/auth/signin:verify', method: 'POST', requestId: requestIdOf(req) }); return false }) : false
      // #1647: this try sends a fresh link, and it said nothing about it, so a person waited for the first one (whose link the new one
      // replaces). It now says a new link is on its way, or, past three an hour, that the newest one already sent is the one to open.
      return NextResponse.json({ error: sent
        ? 'Confirm your email first. We just sent a new confirmation link to this address: open that one (it replaces any earlier link), then sign in again. It usually arrives within a minute; check spam too.'
        : 'Confirm your email first: open the newest confirmation link already sent to this address (earlier links no longer work), then sign in again. You can ask for a new link by signing in again in a little while.', code: 'email_unverified', resent: sent }, { status: 403 })
    }

    const token = await createPasswordSession(user, undefined, { device: deviceLabel(req.headers.get('user-agent')) })
    if (!token) return fail()
    // #417 safety net: a verified account signing in completes any pending conversion queued for its address,
    // so a drain lost at the verification boundary still lands. Best-effort; never blocks the sign-in.
    if (user.email_verified_at !== null) { try { await activateLifecycleForDb(await getDb(), email) } catch (e) { captureError(e, { source: 'route', where: '/api/auth/signin:lifecycle', method: 'POST', requestId: requestIdOf(req) }) } }
    const cookieStore = await cookies()
    cookieStore.set('dazl_session', token, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: SESSION_TTL_S, path: '/' })
    // #416: a preview claim this browser is carrying from a Google attempt (the httpOnly intent cookie, which the page
    // cannot read) is resumed after a password sign-in too. Only an enum goes back; the claim route re-verifies the token.
    const resume = isClaimToken(req.cookies.get(PREVIEW_CLAIM_COOKIE)?.value) ? { resume: 'preview' as const } : {}
    // GetFoolish/dazl-qa#6: the home page's search form or the app (lib/search-entry.ts signInLanding); from: 'home' is the
    // marker a visitor sent over by the home page carries. Only the fixed word is read.
    return NextResponse.json({ ok: true, redirect: await landingAfterSignIn(await getDb(), token, body?.from === 'home'), ...resume })
  } catch (e) {
    captureError(e, { source: 'route', where: '/api/auth/signin', method: 'POST', requestId: requestIdOf(req) })
    return NextResponse.json({ error: 'Something went wrong. Try again.' }, { status: 500 })
  }
}
