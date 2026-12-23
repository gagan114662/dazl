import { billingPage } from './billing-return.ts'
import { isLanding } from './search-entry.ts'
// An invitation link (/app/join#t=...) opened while signed out is redirected to /sign-in, and the browser keeps the
// #fragment across that redirect. The sign-in and sign-up pages keep the token here (this tab only, never sent to a
// server) and return to /app/join with it once the account is signed in, instead of to the home page form, where it would be lost.
const KEY = 'dazl_invite'
const TOKEN = /^[a-f0-9]{64}$/
// A preview claim being continued through password auth (#416): same tab-only rules as the invite above.
const CLAIM_KEY = 'dazl_preview_claim'
const CLAIM_TOKEN = /^[a-f0-9]{32}\.[a-f0-9]{32}$/

export function keepInvite(): void {
  const t = new URLSearchParams(window.location.hash.slice(1)).get('t')
  if (!t || !TOKEN.test(t)) return
  try { sessionStorage.setItem(KEY, t) } catch { /* storage blocked: the invitee opens the link again */ }
  history.replaceState(null, '', window.location.pathname + window.location.search)
}

// GetFoolish/dazl-qa#6: a visitor the home page sent to sign in (?from=home) is marked, this tab only, so signing in
// lands back on the home page's form. Only the fixed word is kept or sent.
const FROM_KEY = 'dazl_from'
export function keepFromHome(): void {
  if (new URLSearchParams(window.location.search).get('from') !== 'home') return
  try { sessionStorage.setItem(FROM_KEY, 'home') } catch { /* storage blocked: sign-in lands by the server's rule */ }
}
export function fromHome(): boolean {
  try { return sessionStorage.getItem(FROM_KEY) === 'home' } catch { return false }
}

// The address just signed up with, for the sign-in form this tab opens next. This tab only, read once, never in the address.
const EMAIL_KEY = 'dazl_sign_in_email'
export function keepSignInEmail(email: string): void {
  try { sessionStorage.setItem(EMAIL_KEY, email) } catch { /* storage blocked: it is typed again */ }
}
export function takeSignInEmail(): string {
  try { const email = sessionStorage.getItem(EMAIL_KEY) ?? ''; sessionStorage.removeItem(EMAIL_KEY); return email } catch { return '' }
}

// `resume` is the sign-in/sign-up API's answer: 'preview' when the browser still carries a Google-path claim intent
// cookie, or a fixed billing page when reviewing Pro. A preview claim or invitation still has priority.
// `landing` is the same answer's redirect: honoured only when it is one of the two fixed landings (the app, or the home
// page's search form: lib/search-entry.ts signInLanding); anything else is the app. Never a free address.
export function afterSignIn(resume?: unknown, landing?: unknown): string {
  let t: string | null = null
  try { t = sessionStorage.getItem(KEY); sessionStorage.removeItem(KEY); sessionStorage.removeItem(FROM_KEY) } catch { /* storage blocked */ }
  const invite = t && TOKEN.test(t) ? `/app/join#t=${t}` : null
  return claimIntent() !== null || resume === 'preview' ? '/preview/claim' : invite ?? billingPage(resume) ?? (isLanding(landing) ? landing : '/app')
}

// Where "Continue with Google" on the sign-in/sign-up pages starts (#416): a tab carrying a preview claim goes through
// the validating preview start route, so choosing Google there does not drop the claim and land on the generic /app.
export function googleStartHref(): string {
  const c = claimIntent()
  return c ? `/api/preview/${c.token}/google` : fromHome() ? '/api/auth/google?from=home' : '/api/auth/google'
}

// Keep a preview-claim token (and what it is for) for the auth round trip (#416). Called only from the preview page.
export function keepClaim(t: string, business: string): void {
  if (!CLAIM_TOKEN.test(t)) return
  try { sessionStorage.setItem(CLAIM_KEY, JSON.stringify({ t, b: business.slice(0, 150) })) } catch { /* storage blocked: the prospect opens the link again */ }
}

// The claim this tab is carrying, kept (not consumed) so a failed sign-in can be retried; the claim page clears it.
export function claimIntent(): { token: string; business: string } | null {
  let raw: string | null = null
  try { raw = sessionStorage.getItem(CLAIM_KEY) } catch { /* storage blocked */ }
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as { t?: unknown; b?: unknown }
    return typeof v.t === 'string' && CLAIM_TOKEN.test(v.t) ? { token: v.t, business: typeof v.b === 'string' ? v.b : '' } : null
  } catch { return null }
}

export function clearClaim(): void {
  try { sessionStorage.removeItem(CLAIM_KEY) } catch { /* storage blocked */ }
}
