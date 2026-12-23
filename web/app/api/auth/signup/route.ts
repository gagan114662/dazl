import { billingIntent, billingPage, clearBillingIntent } from '@/lib/billing-return'
import { NextRequest, NextResponse } from 'next/server'
import { homeFormPresent, signInLanding } from '@/lib/search-entry'
import { createHash, randomBytes, scryptSync } from 'crypto'
import { cookies } from 'next/headers'
import { createPasswordUser, createSession, SESSION_TTL_S } from '@/lib/auth-db'
import { sendSignupNotice, sendVerification } from '@/lib/email-ownership'
import { deliverAccountLink } from '@/lib/account-mail'
import { getDb } from '@/lib/db/client'
import { queuePendingLifecycleDb } from '@/lib/outreach/lifecycle'
import { cleanText, validateEmail, validatePassword } from '@/lib/validate'
import { sameOriginForm, sameOriginJson } from '@/lib/same-origin'
import { SIGN_UP_FORM_ERRORS, signUpFormRedirect, type SignUpFormCode } from '@/lib/signup-form-fallback'
import { clientIp, rateLimit, UNAVAILABLE_RETRY_S } from '@/lib/rate-limit'
import { captureError } from '@/lib/ops/errors'
import { systemMailAvailable } from '@/lib/system-mail'
import { requestIdOf } from '@/lib/ops/request-log'
import { deviceLabel } from '@/lib/sessions'
import { PREVIEW_CLAIM_COOKIE } from '@/lib/auth-google-response'
import { isClaimToken } from '@/lib/scan/preview-claim'
import { track } from '@/lib/analytics/track'
import { SIGNUP_STAMP_FIELD, signUpStampValid } from '@/lib/signup-stamp'

// #357, only while dazl can deliver mail (systemMailAvailable): one answer for every accepted sign-up, whether or not
// the address already has an account. Nobody is signed in here: the new account is marked email_confirmation_required
// and reaches the app only after its owner opens the confirmation link and signs in. An address that already has an
// account gets an email saying someone tried to sign up with it, instead of a different response.
// Without mail delivery, sign-up is exactly main's: the account is made with no confirmation requirement and signed in,
// and a taken address gets main's 400. That keeps the enumeration gap open until a mail sender is configured (#357 stays
// Refs); it never locks out an account that could not be sent a link.
const SIGNUP_ACCEPTED = { ok: true, check_email: true, message: 'Check your email for instructions from dazl. If you receive a confirmation link, open it and then sign in.' }

export async function POST(req: NextRequest) {
  // #1116: the sign-up page's own form posts here natively (form-encoded) when its script has not hydrated it (a slow,
  // failed or stale bundle, or no JavaScript). The same checks and the same account logic run; only the answer differs:
  // a redirect back to a page that says what happened, instead of JSON nobody would read. No field value is ever put
  // in a URL.
  const form = (req.headers.get('content-type') || '').includes('application/x-www-form-urlencoded')
  // #1095: no cross-site sign-up that signs this browser in (login CSRF; see app/api/auth/signin/route.ts)
  if (form ? !sameOriginForm(req) : !sameOriginJson(req)) return form ? signUpFormRedirect(req, 'origin') : NextResponse.json({ error: 'Bad request' }, { status: 400 })
  // one place decides the shape of every answer below
  const fail = (code: SignUpFormCode, json: Record<string, unknown>, status: number, headers?: Record<string, string>) =>
    form ? signUpFormRedirect(req, code) : NextResponse.json(json, { status, ...(headers ? { headers } : {}) })
  const accepted = () => (form ? signUpFormRedirect(req, 'sent') : NextResponse.json(SIGNUP_ACCEPTED))
  const rl = (await rateLimit(`signup:${clientIp(req)}`, 5, 60 * 60 * 1000))
  if (rl.unavailable) return fail('unavailable', { error: 'Sign-up is briefly unavailable. Try again in a moment.', code: 'limits_unavailable' }, 503, { 'Retry-After': String(UNAVAILABLE_RETRY_S) })
  if (!rl.ok) return fail('rate', { error: 'Too many attempts. Try again later.' }, 429, { 'Retry-After': String(rl.retryAfterS) })
  // Read once per request: the account is either made under the requirement with a link sent, or as on main.
  const mail = systemMailAvailable()
  try {
    const body = form
      ? await req.formData().then(fd => ({ email: fd.get('email'), password: fd.get('password'), name: fd.get('name'), business_name: fd.get('business_name'), [SIGNUP_STAMP_FIELD]: fd.get(SIGNUP_STAMP_FIELD) })).catch(() => null)
      : await req.json().catch(() => null)
    const email = validateEmail(body?.email)
    if (!email) return fail('email', { error: 'Enter a valid email address' }, 400)
    const pwError = validatePassword(body?.password)
    if (pwError) return fail('password', { error: pwError }, 400)
    if (mail) {
      // #2259: only a sign-up sent from dazl's own page (lib/signup-stamp.ts) gets an account and an email, new address or
      // taken. Checked only where dazl mails: without a sender nothing leaves the host, and the route stays main's.
      if (!signUpStampValid(body?.[SIGNUP_STAMP_FIELD])) return fail('stale', { error: SIGN_UP_FORM_ERRORS.stale, code: 'stale_form' }, 400)
      // Mail to one address is capped, keyed by the address and not by whether it has an account: past the cap every
      // address gets the same answer and nothing is created or sent, so the cap cannot tell accounts apart either.
      const perAddress = await rateLimit(`signup-email:${createHash('sha256').update(email).digest('hex').slice(0, 32)}`, 3, 60 * 60 * 1000)
      if (perAddress.unavailable) return fail('unavailable', { error: 'Sign-up is briefly unavailable. Try again in a moment.', code: 'limits_unavailable' }, 503, { 'Retry-After': String(UNAVAILABLE_RETRY_S) })
      if (!perAddress.ok) return accepted()
    }

    const salt = randomBytes(16).toString('hex')
    const hash = scryptSync(String(body!.password), salt, 64).toString('hex')
    const id = randomBytes(16).toString('hex')

    // #2054 follow-up: the browser's IANA zone, sent only by the hydrated form's JSON body. The native form post
    // carries none (no script ran to read it) and an invalid one is dropped inside createPasswordUser - either way
    // the account is made with no saved zone and the Settings capture can fill it later; sign-up never fails over it.
    const confirmationId = mail ? randomBytes(12).toString('hex') : undefined
    const made = await createPasswordUser({ id, email, name: cleanText(body!.name, 100), business_name: cleanText(body!.business_name, 150), password_hash: hash, salt, requireConfirmation: mail, confirmationId, timezone: typeof body?.timezone === 'string' ? body.timezone : null })
    if (made === 'exists') {
      if (!mail) {
        // Same response shape as other failures: do not reveal which emails exist.
        return fail('exists', { error: 'We could not create an account with those details. Try signing in instead.' }, 400)
      }
      // The existing account is untouched; its owner hears that someone tried. A failed send changes nothing for the caller.
      await sendSignupNotice(await getDb(), email).catch(e => captureError(e, { source: 'route', where: '/api/auth/signup:notice', method: 'POST', requestId: requestIdOf(req) }))
      return accepted()
    }
    track('signup', id, { method: 'password' })

    // #417: queue the conversion as PENDING: this typed address is unverified, so it cancels nothing and
    // excludes nothing until its owner proves it (verification link, reset link, or Google sign-in). The row
    // is durable, so a lost drain is completed by a later sign-in. Best-effort: never blocks the signup.
    try { await queuePendingLifecycleDb(await getDb(), 'signup', email, id) } catch (e) { captureError(e, { source: 'route', where: '/api/auth/signup:lifecycle', method: 'POST', requestId: requestIdOf(req) }) }
    // The address is unverified until its owner opens this link. For configured mail, a temporary refusal leaves
    // a retryable intent, and the check-email response is the same for every address.
    const db = await getDb()
    await (confirmationId ? deliverAccountLink(db, confirmationId) : sendVerification(db, id)).catch(e => captureError(e, { source: 'route', where: '/api/auth/signup:verify', method: 'POST', requestId: requestIdOf(req) }))
    if (mail) return accepted()
    const token = await createSession(id, undefined, { device: deviceLabel(req.headers.get('user-agent')) })
    const cookieStore = await cookies()
    cookieStore.set('dazl_session', token, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: SESSION_TTL_S, path: '/' })
    // #416: a preview claim this browser is carrying from a Google attempt (the httpOnly intent cookie, which the page
    // cannot read) is resumed after a password sign-in too. Only an enum goes back; the claim route re-verifies the token.
    const claim = isClaimToken(req.cookies.get(PREVIEW_CLAIM_COOKIE)?.value)
    const resume = claim ? { resume: 'preview' } : billingIntent(req)
    if (form) {
      const response = signUpFormRedirect(req, claim ? 'signed_in_claim' : 'signed_in')
      const page = billingPage(resume.resume)
      if (page) response.headers.set('location', page)
      return clearBillingIntent(req, response)
    }
    return clearBillingIntent(req, NextResponse.json({ ok: true, redirect: signInLanding({ homeForm: homeFormPresent(), fromHome: false, hasSearches: false }), ...resume }))
  } catch (e) {
    captureError(e, { source: 'route', where: '/api/auth/signup', method: 'POST', requestId: requestIdOf(req) })
    return fail('failed', { error: 'Something went wrong. Try again.' }, 500)
  }
}
