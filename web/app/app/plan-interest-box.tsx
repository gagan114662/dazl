'use client'
import { useState } from 'react'
import { PLAN_INTEREST_BUTTON, PLAN_INTEREST_HEADING, PLAN_INTEREST_WITHDRAW, planInterestConfirmed, planInterestFailure, planInterestLine, planInterestReason, type PlanInterestState } from '@/lib/plan-interest-copy'

// GetFoolish/dazl-qa#2, owner decision 2026-12-08: "No dead end at launch. Give refused users a 'Tell me when plans
// open' box that saves their email." Mounted under every refusal nothing the person does can change, while no plan can
// be bought (show: offersPlanInterest(text, billing), lib/plan-interest-copy.ts).
// state: from the page's own GET /api/usage (planInterestState), null until it answers; the box is there either way,
// and names the account's address once it knows it. The address is the signed-in account's, shown and not typed: there
// is no field. One press saves the sign-up (POST /api/plan-interest); the confirmation replaces the button, and a later
// visit starts in that confirmed state because the usage read says so. The confirmed state has one small control,
// "Don't email me", which deletes the sign-up (DELETE) and brings the button back. An answer that is not OK says what
// that answer means (planInterestFailure). reason: the refusal that led here, stored with the row.
// onChange: lets the page mark its own state, so a second box on the same page follows.
export default function PlanInterestBox({ show, state, reason, onChange }: { show: boolean; state: PlanInterestState | null; reason?: unknown; onChange?: (next: PlanInterestState) => void }) {
  // what this box itself last did, until the page's state says the same
  const [mine, setMine] = useState<PlanInterestState | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')
  if (!show) return null
  const now = mine ?? state
  const confirmed = now?.registered ? now.email : null
  async function call(method: 'POST' | 'DELETE') {
    setBusy(true); setFailed('')
    const r = method === 'POST'
      ? await fetch('/api/plan-interest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: planInterestReason(reason) }) }).catch(() => null)
      : await fetch('/api/plan-interest', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null)
    const j = r?.ok ? await r.json().catch(() => null) as { plan_interest?: unknown; email?: unknown } | null : null
    setBusy(false)
    if (j && typeof j.plan_interest === 'boolean' && typeof j.email === 'string') { const next = { registered: j.plan_interest, email: j.email }; setMine(next); onChange?.(next) }
    else setFailed(planInterestFailure(r?.status ?? 0))
  }
  return (
    <div className="mt-3 rounded-dazl-notice border border-dazl-notice-line bg-dazl-surface px-4 py-3 text-left text-sm font-normal text-dazl-ink" data-testid="plan-interest" data-state={confirmed ? 'confirmed' : 'open'}>
      <h3 className="font-semibold">{PLAN_INTEREST_HEADING}</h3>
      {confirmed
        ? <>
          <p className="mt-1" role="status" data-testid="plan-interest-confirmed">{planInterestConfirmed(confirmed)}</p>
          <button type="button" className="mt-1 text-xs text-dazl-muted underline" disabled={busy} data-testid="plan-interest-withdraw" onClick={() => void call('DELETE')}>{PLAN_INTEREST_WITHDRAW}</button>
        </>
        : <>
          <p className="mt-1 text-dazl-muted" data-testid="plan-interest-line">{planInterestLine(now?.email)}</p>
          <button type="button" className="btn-primary btn-sm mt-2" disabled={busy} onClick={() => void call('POST')}>{PLAN_INTEREST_BUTTON}</button>
        </>}
      {failed && <p className="mt-2 text-dazl-muted" role="alert" data-testid="plan-interest-failed">{failed}</p>}
    </div>
  )
}
