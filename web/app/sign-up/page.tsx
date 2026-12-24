import { connection } from 'next/server'
import { readPublicTrialAllowance } from '../trial-allowance'
import SignUpForm from './sign-up-form'
import { signUpFormError } from '@/lib/signup-form-fallback'
import { signUpStamp } from '@/lib/signup-stamp'

// Runtime deployment availability only (#668): whether a trial is funded here is an env fact read at request time,
// never baked into the build and never implying anything about this specific visitor's own trial eligibility or use.
// trialFundable, never operatorKey() alone: the operator key makes a trial POSSIBLE, but admitTrialScan also
// requires trialCaps() to resolve (spend ceilings, TinyFish) - a deployment can have the key set with those absent,
// which refuses every trial as not_configured despite looking funded (review of #670, production was in that state).
// connection() with NO Suspense boundary around it, plus `instant = false` (review of #670): with no Suspense
// ancestor Next cannot stream a fallback-then-swap for this piece, so the route blocks until connection() resolves
// (near-instant) and sends the complete real HTML in one shot - the form is in the initial markup, not hidden
// behind an inline swap script. A Suspense-wrapped version of this exact pattern (await connection() inside the
// boundary) is what broke JS-disabled signup (test/smoke/auth-form-fallback.smoke.mjs) and is why /reset, which
// keeps that Suspense wrapper, is excluded from that smoke's cases. Without any dynamic API call at all,
// cacheComponents prerenders this route fully static at build time, baking in whatever env the build machine
// happened to have - connection() is what keeps this a live, per-request read; `instant = false` is what lets
// cacheComponents allow a blocking (non-prerendered) route without a Suspense boundary.
export const instant = false
// #1116: when the form was posted natively (its script had not hydrated it), the route redirects back here with the
// outcome as a short code: ?sent=1 or ?error=<code>. The page renders it on the server, so it shows with no script at all.
export default async function SignUp({ searchParams }: { searchParams: Promise<{ sent?: string | string[]; error?: string | string[]; resend?: string | string[] }> }) {
  await connection()
  const q = await searchParams
  return <SignUpForm trialRule={readPublicTrialAllowance()} stamp={signUpStamp()} sentWithoutScript={q.sent === '1'} errorWithoutScript={signUpFormError(q.error)} resendResult={typeof q.resend === 'string' ? q.resend : undefined} />
}
