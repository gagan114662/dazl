"use client"
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import Link from 'next/link'
import { afterSignIn, fromHome, keepFromHome, keepInvite, keepSignInEmail, takeSignInEmail } from '@/lib/invite-return'
import { ClaimContextBanner, useClaimContext } from '../preview/claim/context-banner'
import { ResendConfirmation, ResendConfirmationButton } from '../resend-confirmation'

const errorClass = 'text-dazl-alert text-sm font-medium mb-4 bg-red-50 border border-red-200 rounded-dazl-notice px-3 py-2'

// After signing in: the home page's search form (lib/search-entry.ts), an invitation or a preview claim. The home page is
// another app on this origin, so the browser loads the address; the router would look for a route of this app.
function leaveFor(to: string) { window.location.assign(to) }

// sentWithoutScript / errorWithoutScript (#1116): the outcome of a NATIVE post of this form (it was submitted before or
// without its script; the route redirected back with a code). Rendered on the server, so they show with no script.
// trialRule (#1704): the free-search rule line (lib/trial-copy.ts trialRuleLine), read by the page on the server; sign-in shows the same one.
export default function SignUpForm({ trialRule = '', stamp = '', sentWithoutScript = false, errorWithoutScript = '', resendResult }: { trialRule?: string; stamp?: string; sentWithoutScript?: boolean; errorWithoutScript?: string; resendResult?: string }) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(errorWithoutScript)
  const claim = useClaimContext()
  // #357: while dazl can mail a link, sign-up does not sign in: the same check_email answer comes back for a new and a
  // taken address, and the app opens after the emailed link is confirmed and the account signs in (the sign-in route
  // then resumes an invitation or preview claim this browser carries). Without mail delivery the route answers as on
  // main and this form continues into the app as before.
  const [sent, setSent] = useState('')

  useEffect(() => { keepFromHome(); keepInvite() }, [])

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setLoading(true); setError('')
    const fd = new FormData(e.currentTarget)
    try {
      const res = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: fd.get('email'),
          password: fd.get('password'),
          name: fd.get('name'),
          business_name: fd.get('business_name'),
          // #2054 follow-up: the browser's IANA zone, saved as the account's zone (its day for caps and reset times).
          // Only this hydrated path can read it; a native post carries none and the account starts on UTC.
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          form_stamp: fd.get('form_stamp'),
        })
      })
      const data = await res.json()
      if (!res.ok) { setError(data.error || 'Signup failed'); setLoading(false); return }
      if (data.check_email === true) { const email = String(fd.get('email') ?? ''); keepSignInEmail(email); setSent(email); return }
      leaveFor(afterSignIn(data.resume, data.redirect))
    } catch {
      setError('Could not create your account. Check your connection and try again.')
      setLoading(false)
    }
  }

  // Non-assertive on purpose: the same answer covers a sent link, a taken address (which gets a notice instead), a
  // capped address and a failed send, so the page never claims delivery it cannot know happened.
  if (sent || sentWithoutScript) {
    return (
      <main id="main" className="min-h-screen flex items-center justify-center glow px-4 py-10">
        <div className="card p-8 sm:p-10 w-full max-w-sm shadow-sm text-center" role="status">
          <Link href="/" className="text-2xl leading-7 font-extrabold tracking-[-0.085em] block w-fit min-w-11 py-2 -mt-2 mb-4">dazl<span aria-hidden="true" className="ml-1 align-top text-base leading-5 text-dazl-accent">✳</span></Link>
          <h1 className="text-2xl font-medium mb-3">Check your email</h1>
          <p className="text-dazl-muted text-sm mb-4">Look for an email from dazl at {sent ? <span className="text-dazl-ink break-all">{sent}</span> : 'the address you entered'}. Open the latest confirmation link, then sign in with your password. The link works once, for up to 24 hours.</p>
          <p className="text-dazl-muted text-sm">Nothing arrived? Check your spam folder or request another link.</p>
          {sent ? <ResendConfirmationButton email={sent} /> : <ResendConfirmation result={resendResult} />}
          <a href="/sign-in" className="btn-primary inline-block !py-3 px-6">Sign in</a>
        </div>
      </main>
    )
  }

  return (
    <main id="main" className="min-h-screen flex items-center justify-center glow px-4 py-10">
      <div className="card p-4 sm:p-8 w-full max-w-md shadow-sm">
        <Link href="/" className="text-2xl leading-7 font-extrabold tracking-[-0.085em] block w-fit min-w-11 mx-auto py-2 -mt-2 sm:mb-2">dazl<span aria-hidden="true" className="ml-1 align-top text-base leading-5 text-dazl-accent">✳</span></Link>
        <h1 className="text-3xl leading-8 font-medium mb-1 text-center">Create your account</h1>
        <p className="text-dazl-muted text-sm mb-1 sm:mb-4 text-center">
          A search is one run that looks for businesses that need what you sell. {trialRule ? 'No card needed.' : 'Free searches are unavailable right now.'}
        </p>
        <ClaimContextBanner business={claim.business} action="Create your account" />
        <a href={claim.googleHref} data-testid="google-primary" className="btn-primary !py-3 hover:!bg-dazl-accent w-full flex items-center justify-center gap-2 text-sm">Continue with Google</a>
        {/* Said only where a free first search can really run (#1428: the rule is empty otherwise); the spacing stays the same either way. */}
        <p className="text-xs text-dazl-muted text-center mt-1 sm:mt-2 mb-2 sm:mb-3" data-testid="trial-rule">{trialRule}</p>
        <div className="flex items-center gap-3 text-dazl-muted text-xs mb-1 sm:mb-3"><span className="h-px flex-1 bg-dazl-line" />or use email<span className="h-px flex-1 bg-dazl-line" /></div>
        {error && <p role="alert" className={errorClass}>{error}</p>}
        {/* action (#1116): before or without the script, the browser posts the form to the same route the script calls, which
            answers a native post with a redirect back here (?sent=1 / ?error=code). It used to post to this page and reload silently. */}
        <form method="post" action="/api/auth/signup" onSubmit={handleSubmit} className="flex flex-col gap-1.5 sm:gap-2.5" data-testid="sign-up-form">
          {/* #2259: the page's signed stamp (lib/signup-stamp.ts), posted by both the scripted and the native submit. */}
          <input type="hidden" name="form_stamp" value={stamp} />
          {/* #1782: the short fields pair up on wider screens (name + company, email + password) and stack on
              phones, where a paired column is ~153px and too cramped; the password rules line stays under the
              password field. Phone spacing is tighter so the stacked card still fits the viewport. */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 sm:gap-2.5">
            <label className="flex flex-col gap-1 text-sm text-dazl-ink">Your name
            <input name="name" type="text" required placeholder="Your name" autoComplete="name"
              className="field" />
            </label>
            <label className="flex flex-col gap-1 text-sm text-dazl-ink">Company (optional)
            <input name="business_name" type="text" placeholder="Company (optional)" autoComplete="organization"
              className="field" />
            </label>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 sm:gap-2.5">
            <label className="flex flex-col gap-1 text-sm text-dazl-ink">Email
            <input name="email" type="email" required placeholder="you@company.com" autoComplete="email"
              className="field" />
            </label>
            <div className="flex flex-col gap-1">
              <label className="flex flex-col gap-1 text-sm text-dazl-ink">Password
                <input name="password" type="password" required minLength={10} autoComplete="new-password"
                  aria-describedby="signup-password-rules" className="field" />
              </label>
              <p id="signup-password-rules" className="text-xs text-dazl-muted">Use at least 10 characters, including a letter and a number.</p>
            </div>
          </div>
          <button type="submit" disabled={loading}
            className="flex items-center justify-center gap-2 bg-transparent text-dazl-ink border border-dazl-ink hover:bg-dazl-wash px-6 py-2.5 sm:py-3 min-h-11 rounded-dazl-control font-bold transition text-sm disabled:opacity-50">
            {loading ? 'Creating account…' : 'Create your account'}
          </button>
        </form>
        <p className="mt-2 sm:mt-3 text-sm text-dazl-muted text-center">
          Already have an account? <a href="/sign-in" className="text-dazl-ink underline underline-offset-2 hover:underline">Sign in</a>
        </p>
        <p className="mt-1 sm:mt-2 text-xs text-dazl-muted text-center">
          By creating an account you agree to the <a href="/terms" className="underline underline-offset-2 hover:text-dazl-ink">Terms</a> and <a href="/privacy" className="underline underline-offset-2 hover:text-dazl-ink">Privacy Policy</a>.
        </p>
      </div>
    </main>
  )
}

// What a return to /sign-in says: a Google sign-in outcome (?error=) or a finished password reset (?reset=1, which wins).
const SIGN_IN_ERRORS: Record<string, string> = {
  google_failed: 'Google sign-in did not work. Try again.', google_unavailable: 'Google sign-in is not available right now.',
  google_email_unverified: 'Your Google email is not verified, so we cannot use it.',
  google_email_exists: 'An account with this email already exists. Sign in with your password.', too_many: 'Too many attempts. Try again later.', unavailable: 'Sign-in is briefly unavailable. Try again in a moment.',
}
function signInNotice(search: string): string {
  const q = new URLSearchParams(search)
  if (q.get('reset') === '1') return 'Your password is changed and every device was signed out. Sign in with the new password.'
  const e = q.get('error')
  return e && Object.hasOwn(SIGN_IN_ERRORS, e) ? SIGN_IN_ERRORS[e] : ''
}
const noSubscribe = () => () => {}

// The sign-in form. trialRule (#1704): the free-search rule line, read by app/sign-in/page.tsx at request time. The page's
// own address is read as an external store (empty on the server) so the return notice needs no state set in an effect.
// email: the address a confirmation link just confirmed. Without one, the address signed up with in this tab is filled in.
export function SignInForm({ trialRule = '', confirmed = false, email = '' }: { trialRule?: ReactNode; confirmed?: boolean; email?: string }) {
  const [loading, setLoading] = useState(false)
  const search = useSyncExternalStore(noSubscribe, () => window.location.search, () => '')
  // null until the form is submitted: until then the address's notice shows; a submit replaces it, as before
  const [submitError, setError] = useState<string | null>(null)
  const [pendingEmail, setPendingEmail] = useState('')
  const error = submitError ?? signInNotice(search)
  const resetComplete = submitError === null && new URLSearchParams(search).get('reset') === '1'
  const claim = useClaimContext()
  const emailField = useRef<HTMLInputElement>(null)
  useEffect(() => {
    keepFromHome(); keepInvite()
    const signedUp = takeSignInEmail()
    if (signedUp && emailField.current && !emailField.current.value) emailField.current.value = signedUp
  }, [])

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setLoading(true); setError(''); setPendingEmail('')
    const fd = new FormData(e.currentTarget)
    try {
      const res = await fetch('/api/auth/signin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: fd.get('email'), password: fd.get('password'), ...(fromHome() ? { from: 'home' } : {}) })
      })
      const data = await res.json()
      if (!res.ok) {
        if (data.code === 'email_unverified') setPendingEmail(String(fd.get('email') ?? ''))
        setError(data.error || 'Sign in failed'); setLoading(false); return
      }
      leaveFor(afterSignIn(data.resume, data.redirect))
    } catch {
      setError('Could not sign you in. Check your connection and try again.')
      setLoading(false)
    }
  }

  return (
    <main id="main" className="min-h-screen flex items-center justify-center glow px-4 py-10">
      <div className="card p-8 sm:p-10 w-full max-w-sm shadow-sm">
        <Link href="/" className="text-2xl leading-7 font-extrabold tracking-[-0.085em] block w-fit min-w-11 mx-auto py-2 -mt-2 mb-2">dazl<span aria-hidden="true" className="ml-1 align-top text-base leading-5 text-dazl-accent">✳</span></Link>
        {confirmed ? <>
          <h1 className="text-2xl leading-8 font-medium mb-1 text-center" aria-live="polite">Your email is confirmed.</h1>
          <p className="text-dazl-muted text-sm mb-6 text-center">Sign in to start finding buyers.</p>
        </> : <>
          <h1 className="text-3xl leading-8 font-medium mb-1 text-center">Sign in</h1>
          <p className="text-dazl-muted text-sm mb-6 text-center">Continue with Google or sign in with your email.</p>
        </>}
        <ClaimContextBanner business={claim.business} action="Sign in" />
        {!confirmed && <>
        <a href={claim.googleHref} data-testid="google-primary" className="btn-primary !py-3 hover:!bg-dazl-accent w-full flex items-center justify-center gap-2 text-sm">Continue with Google</a>
        <p className="text-xs text-dazl-muted text-center mt-2 mb-4" data-testid="trial-rule">{trialRule}</p>
        <div className="flex items-center gap-3 text-dazl-muted text-xs mb-4"><span className="h-px flex-1 bg-dazl-line" />or use email<span className="h-px flex-1 bg-dazl-line" /></div>
        </>}
        {error && (resetComplete
          ? <p role="status" className="text-dazl-ink text-sm mb-4 bg-dazl-notice rounded-dazl-notice px-3 py-2">{error}</p>
          : <p role="alert" className={errorClass}>{error}</p>)}
        {pendingEmail && <ResendConfirmationButton email={pendingEmail} />}
        <form method="post" onSubmit={handleSubmit} className="flex flex-col gap-3" data-testid="account-signin-form">
          <label className="flex flex-col gap-1 text-sm text-dazl-ink">Email
            <input ref={emailField} name="email" type="email" required defaultValue={email} placeholder="you@company.com" autoComplete={confirmed ? 'username' : 'email'}
              onChange={() => { if (pendingEmail) { setPendingEmail(''); setError('') } }}
              className="field" />
          </label>
          <label className="flex flex-col gap-1 text-sm text-dazl-ink">Password
            <input name="password" type="password" required placeholder="Password" autoComplete="current-password"
              className="field" />
          </label>
          <button type="submit" disabled={loading}
            className={confirmed ? 'btn-primary !py-3 w-full text-sm disabled:opacity-50' : 'flex items-center justify-center gap-2 bg-transparent text-dazl-ink border border-dazl-ink hover:bg-dazl-wash px-6 py-3 rounded-dazl-control font-bold transition text-sm mt-1 disabled:opacity-50'}>
            {loading ? 'Signing in…' : confirmed ? 'Sign in and continue' : 'Sign in'}
          </button>
        </form>
        <p className="mt-3 text-sm text-center"><a href="/reset" className="inline-flex items-center min-h-11 text-dazl-muted underline underline-offset-2">Forgot password?</a></p>
        {confirmed ? <p className="mt-2 text-sm text-center"><a href="/sign-in" className="underline underline-offset-2">Other sign-in options</a></p> : <p className="mt-2 text-sm text-dazl-muted text-center">
          No account? <a href="/sign-up" className="inline-flex items-center min-h-11 text-dazl-ink underline underline-offset-2 hover:underline">Create an account</a>
        </p>}
      </div>
    </main>
  )
}
