'use client'
import { useEffect, useState } from 'react'
import { trialRefusalNotice, noticeAccount, TRIAL_REFUSAL_COPY, ACCOUNT_LOAD_FAILED, type NoticeAccount } from '@/lib/trial-copy'
import { googleAccountHint, GOOGLE_LINK_RESULT_COOKIE, readGoogleLinkResult } from '@/lib/google-link'
import { offersPlanInterest, type PlanInterestState } from '@/lib/plan-interest-copy'
// the @/ path (not ./): the render tests' loader resolves only @/ imports to .tsx files (test/helpers/app-tsx-loader.mjs)
import PlanInterestBox from '@/app/app/plan-interest-box'

// #1095: a refused free-trial scan, in words, with the way forward (never the raw code). Google-required on a password
// account links Google to THIS account and comes back to this page with the same search ready to run.
export const PENDING_SEARCH_KEY = 'dazl_pending_search'
type Account = NoticeAccount

// step: where on the page the search was started (the first-run steps), so the page can reopen there.
// at: when it was first saved; a re-save after a failed link keeps it, so retries never extend the 30 minutes.
export function savePendingSearch(query: string, step?: string, at = Date.now()): void {
  try { sessionStorage.setItem(PENDING_SEARCH_KEY, JSON.stringify({ query, step: step ?? null, at })) } catch { /* private mode: the search is retyped */ }
}
// The search saved before leaving for Google, if it is recent (30 min); read once. Read it only after a link that
// worked: after a failed one it stays for the next attempt.
export function takePendingSearch(): { query: string; step: string | null; at: number } | null {
  try {
    const raw = sessionStorage.getItem(PENDING_SEARCH_KEY)
    sessionStorage.removeItem(PENDING_SEARCH_KEY)
    const v = raw ? JSON.parse(raw) as { query?: unknown; step?: unknown; at?: unknown } : null
    return v && typeof v.query === 'string' && typeof v.at === 'number' && Date.now() - v.at < 30 * 60_000 ? { query: v.query, step: typeof v.step === 'string' ? v.step : null, at: v.at } : null
  } catch { return null }
}
// The result of a Google link this page asked for, read once (#1319: from the short-lived cookie the callback sets, never
// the address; an old ?google= address is still read and removed from the address bar).
export function takeGoogleLinkResult(): { ok: boolean; text: string } | null {
  if (typeof window === 'undefined') return null
  const { result, search } = readGoogleLinkResult({ search: window.location.search, cookie: document.cookie })
  if (!result) return null
  // cleared so a reload shows nothing: the cookie lib/auth-google-response.ts setLinkResultCookie set is matched by
  // (name, domain, path); with and without the Domain the server may have given it
  for (const domain of ['', `; Domain=.${window.location.hostname}`]) document.cookie = `${GOOGLE_LINK_RESULT_COOKIE}=; Max-Age=0; Path=/app; SameSite=Lax${domain}`
  if (search !== window.location.search) window.history.replaceState(null, '', window.location.pathname + search + window.location.hash)
  return result
}

// The account, or ACCOUNT_LOAD_FAILED when it could not be read (the notice then still offers Link Google, never nothing).
async function loadAccount(): Promise<Account | typeof ACCOUNT_LOAD_FAILED> {
  const [email, reauth] = await Promise.all([
    fetch('/api/auth/email').then(r => r.ok ? r.json() : null).catch(() => null),
    fetch('/api/auth/reauth').then(r => r.ok ? r.json() : null).catch(() => null),
  ])
  return noticeAccount(email, reauth)
}

// billing: GET /api/usage's billing_available, from the page (false until it loads: nothing is offered for sale unseen).
// planInterest / onPlanInterest (GetFoolish/dazl-qa#2, owner decision 2026-12-08): the page's plan-interest state from the
// same usage read, and its setter; a refusal nothing can change, while no plan can be bought, carries the "Tell me when
// plans open" box under its words.
export default function TrialRefusalNotice({ reason, query, step, text, billing = false, planInterest = null, onPlanInterest }: { reason: unknown; query: string; step?: string; text?: string; billing?: boolean; planInterest?: PlanInterestState | null; onPlanInterest?: (next: PlanInterestState) => void }) {
  const [account, setAccount] = useState<Account | typeof ACCOUNT_LOAD_FAILED | null>(null)
  const [here, setHere] = useState('/app')
  const [note, setNote] = useState('')
  const [password, setPassword] = useState('')
  useEffect(() => {
    void loadAccount().then(setAccount)
    queueMicrotask(() => setHere(window.location.pathname + window.location.search))
    // signing in again in another tab: read the account again when the user comes back to this one
    const back = () => { if (document.visibilityState === 'visible') void loadAccount().then(setAccount) }
    document.addEventListener('visibilitychange', back)
    return () => document.removeEventListener('visibilitychange', back)
  }, [])
  const n = trialRefusalNotice(reason, here, account, billing)
  async function reauth(e: React.FormEvent) {
    e.preventDefault()
    const r = await fetch('/api/auth/reauth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) }).catch(() => null)
    const j = r ? await r.json().catch(() => ({})) : {}
    setPassword('')
    if (r?.ok) { setNote(''); void loadAccount().then(setAccount); return }
    setNote(typeof j.error === 'string' ? j.error : 'That password did not work. Try again.')
  }
  return (
    <div className="rounded-dazl-notice border border-dazl-notice-line bg-dazl-notice px-4 py-3 text-sm text-dazl-ink" data-testid="trial-refusal-notice">
      {/* text replaces only the lead sentence: the confirm-email / password steps after it still show */}
      <p role="alert">{text ? n.text.replace(TRIAL_REFUSAL_COPY.google_required.text, text) : n.text}</p>
      {/* #1319: which Google account to pick, before the round trip (the link needs this account's mailbox) */}
      {n.actions.some(a => a.kind === 'link_google') && account && account !== ACCOUNT_LOAD_FAILED && googleAccountHint(account.email) && <p className="mt-1 text-dazl-muted" data-testid="google-account-hint">{googleAccountHint(account.email)}</p>}
      {n.actions.length > 0 && <div className="mt-3 flex flex-wrap items-center gap-2">
        {n.actions.map(a => a.kind === 'reauth'
            ? <form key={a.kind} method="post" onSubmit={e => void reauth(e)} className="flex flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor="trial-reauth-password">Your password</label>
              <input id="trial-reauth-password" type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} placeholder="Your password" className="field !py-1.5 text-sm" />
              <button type="submit" className="btn-primary btn-sm">{a.label}</button>
            </form>
            : <a key={a.kind} href={a.href} onClick={() => { if (a.kind === 'link_google') savePendingSearch(query, step) }} className={a.kind === 'link_google' ? 'btn-primary btn-sm' : 'btn-ghost btn-sm'}>{a.label}</a>)}
      </div>}
      {note && <p className="mt-2 text-dazl-muted" role="status">{note}</p>}
      <PlanInterestBox show={offersPlanInterest(n.text, billing)} state={planInterest} reason={reason} onChange={onPlanInterest} />
    </div>
  )
}
