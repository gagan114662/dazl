'use client'
import { useEffect, useState } from 'react'
import { PLAN_PRICE_USD_MONTHLY } from '@/lib/plans'
import { proOfferLines, type ProSearchOffer } from '@/lib/billing/pro-offer-copy'
import { panelError } from './panel-error'
import { trialCopy, trialSummary, unlimitedTrialDailyCap, type TrialBlock } from '@/lib/trial-copy'
import { usageLine } from '@/lib/plan-usage-copy'
import { BILLING_BETA_TEXT } from '@/lib/beta'
import { offersPlanInterest, planInterestState } from '@/lib/plan-interest-copy'
import PlanInterestBox from '../plan-interest-box'

type Usage = { finished_searches?: number; plan: string; has_key: boolean; scans_used: number; scan_limit: number | null; billing_status: string | null; can_manage_billing: boolean; trial: TrialBlock | null; plan_interest?: boolean; plan_interest_email?: string }

// What the subscription's Stripe status means for the user (lib/billing/stripe.ts statusEffect decides the plan; this
// only explains it). Statuses not listed need no note.
const STATUS_NOTE: Record<string, string> = {
  past_due: 'Your last payment failed. Stripe is retrying it - update your card in Manage billing to keep Pro.',
  unpaid: 'Your subscription is unpaid, so the plan is back to Free. Use Manage billing to update your payment method.',
  incomplete: 'Your payment did not complete, so the plan is still Free.',
  incomplete_expired: 'Your payment did not complete in time, so the plan is still Free.',
  paused: 'Your subscription is paused, so the plan is Free until it resumes.',
  canceled: 'Your Pro subscription has ended. You are on the Free plan.',
}

const OWNER_ONLY = 'Ask a workspace owner to manage billing.'

// The server controls which plans are offered. Only a workspace owner can open Stripe.
export default function PlanPanel({ billingAvailable = false, searchOffer = { includedSearches: 0, ready: false } }: { billingAvailable?: boolean; searchOffer?: ProSearchOffer }) {
  const [u, setU] = useState<Usage | null>(null)
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const [msg, setMsg] = useState('')
  // The return from Stripe Checkout (lib/billing/stripe.ts success_url / cancel_url). The URL is not evidence of a
  // payment (anyone can type it): what the panel says comes only from the plan the server holds, which only a signed
  // Stripe webhook changes.
  const [back, setBack] = useState<'success' | 'cancelled' | null>(null)
  const [checking, setChecking] = useState(false)
  useEffect(() => {
    const b = new URLSearchParams(window.location.search).get('billing')
    const ret = b === 'success' || b === 'cancelled' ? b : null
    let tries = 0, stop = false
    // after a successful checkout the plan changes when Stripe's webhook arrives: re-read for a short while
    const load = () => void fetch('/api/usage').then(r => (r.ok ? r.json() : null)).then((j: Usage | null) => {
      if (stop) return
      if (!j) { setFailed(true); setChecking(false); return }
      setBack(ret); setU(j)
      const again = ret === 'success' && j.plan !== 'pro' && ++tries < 10
      setChecking(again)
      if (again) setTimeout(load, 2000)
    }).catch(() => { if (!stop) { setFailed(true); setChecking(false) } })
    load()
    return () => { stop = true }
  }, [])

  async function go(path: string) {
    if (opening) return
    setOpening(true)
    setMsg('')
    try {
      const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      const j = await r.json()
      if (r.ok && j.url) { window.location.href = j.url; return }
      setMsg(panelError(j.error, 'Could not open Stripe. Please try again.', { forbidden: OWNER_ONLY }))
    } catch { setMsg('Could not reach Stripe. Check your connection and try again.') }
    setOpening(false)
  }

  if (failed) return <p role="alert">Could not confirm your plan. <button className="btn-ghost" onClick={() => window.location.reload()}>Reload plan</button></p>
  if (!u) return <p role="status">Loading plan…</p>
  const manage = u.plan === 'pro' || (!!u.billing_status && !['canceled', 'incomplete_expired'].includes(u.billing_status))
  const owner = u.can_manage_billing === true
  const note = !owner && (u.billing_status === 'unpaid' || u.billing_status === 'past_due')
    ? 'The workspace has an outstanding payment.'
    : u.billing_status ? STATUS_NOTE[u.billing_status] : undefined
  const trialDailyCap = u.trial && unlimitedTrialDailyCap(u.trial)
  return (
    <div className="card p-6 mb-4" data-testid="plan-panel">
      <h3 className="font-semibold mb-2">Current plan <span className="badge ml-2" data-testid="plan-badge">{u.plan === 'pro' ? 'Pro' : 'Free'}</span></h3>
      {back === 'success' && <p className="text-sm mb-2" data-testid="billing-return">{u.plan === 'pro'
        ? 'Your Pro plan is active.'
        : checking
          ? 'Checking your subscription with Stripe. This updates as soon as Stripe confirms it.'
          : 'No confirmed subscription yet. If you just finished checkout it can take a minute to show here; refresh this page. Your plan stays as shown until Stripe confirms it.'}</p>}
      {back === 'cancelled' && <p className="text-sm text-[#555] mb-2" data-testid="billing-return">{`Checkout was not completed. Your plan is still ${u.plan === 'pro' ? 'Pro' : 'Free'}.`}</p>}
      {note && <p className="text-sm mb-2" data-testid="billing-status">{note}</p>}

      {/* #1704: while a Free account is on its free searches its monthly quota (which leaves them out) is not shown beside
          them, so "0 of 50 used" never sits next to the free-search count. Pro distinguishes the monthly limit from access to funded searches. */}
      {(!u.trial || u.plan === 'pro') && <p className="text-[#555] text-sm mb-4" data-testid="plan-usage">{usageLine({ ...u, trial: null })}</p>}
      {/* The trial line follows the server's reason (lib/trial-copy.ts), the same words as Home and Plays: unavailable or throttled is never "used up". */}
      {u.trial && (() => { const t = trialSummary(u.trial, billingAvailable); return (
        <>
          <p className="text-[#555] text-sm mb-4" data-testid="trial-status" data-state={t.state}>{t.text}</p>
          {u.trial.blocked === 'google_required' && <a className="btn-ghost mb-3" href={trialCopy(u.trial, billingAvailable).next.href}>Link Google</a>}
          {billingAvailable && (t.state === 'exhausted' || u.trial.blocked === 'domain_used') && <a className="btn-ghost mb-3" href="/contact">Contact support</a>}
          {/* GetFoolish/dazl-qa#2 (owner decision 2026-12-08): no plan to buy yet, so the person can ask to be told when there is */}
          <div className="mb-4 empty:hidden"><PlanInterestBox show={offersPlanInterest(t.text, billingAvailable)} state={planInterestState(u)} reason={u.trial.blocked} onChange={next => setU(x => x ? { ...x, plan_interest: next.registered, plan_interest_email: next.email } : x)} /></div>
        </>
      ) })()}
      {trialDailyCap && <p className="text-[#555] text-sm mb-4" data-testid="trial-daily-cap">{trialDailyCap}</p>}
      {owner && billingAvailable && !manage && <div className="mb-3 space-y-2 text-sm">
        <p>Dazl Pro · US${PLAN_PRICE_USD_MONTHLY.pro} per month. Renews monthly until canceled.</p>
        {proOfferLines(searchOffer).map(line => <p key={line}>{line}</p>)}
        {u.has_key === false && <p className="font-semibold">This workspace has no saved provider connection. {searchOffer.includedSearches > 0 && searchOffer.ready ? `Upgrading adds the ${searchOffer.includedSearches} included searches a month and will not unlock bulk domain imports.` : 'Upgrading will not unlock more searches or bulk domain imports.'}</p>}
        <p>Review the total in Stripe before you subscribe. You can stay on Free.</p>
      </div>}
      {!owner && (billingAvailable || manage)
        ? <p className="text-sm text-[#555]">{OWNER_ONLY}</p>
        : manage
        ? <button disabled={opening} onClick={() => go('/api/billing/portal')} className="btn-ghost">Manage billing</button>
        : billingAvailable ? <button disabled={opening} onClick={() => go('/api/billing/checkout')} className="btn-primary">Upgrade to Pro</button>
          : <p className="text-sm text-[#555]" data-testid="beta-free">{BILLING_BETA_TEXT}</p>}
      {msg && <p role="alert" className="text-sm text-[#555] mt-3">{msg}</p>}
    </div>
  )
}
