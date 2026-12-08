'use client'
import { useState } from 'react'
import { PLAN_INTEREST_BUTTON, PLAN_INTEREST_FAILED, PLAN_INTEREST_HEADING, planInterestConfirmed, planInterestLine, planInterestReason, type PlanInterestState } from '@/lib/plan-interest-copy'

// GetFoolish/dazl-qa#2, owner decision 2026-12-08: "No dead end at launch. Give refused users a 'Tell me when plans
// open' box that saves their email." Mounted under every refusal nothing the person does can change, while no plan can
// be bought (show: offersPlanInterest(text, billing), lib/plan-interest-copy.ts).
// state: from the page's own GET /api/usage (planInterestState), null until it answers; the box is there either way,
// and names the account's address once it knows it. The address is the signed-in account's, shown and not typed: there
// is no field. One press saves it (POST /api/plan-interest); the confirmation replaces the button, and a later visit
// starts in that confirmed state because the usage read says so. reason: the refusal that led here, stored with the row.
// onSaved: lets the page mark its own state, so a second box on the same page confirms too.
export default function PlanInterestBox({ show, state, reason, onSaved }: { show: boolean; state: PlanInterestState | null; reason?: unknown; onSaved?: (email: string) => void }) {
  const [saved, setSaved] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!show) return null
  const confirmed = saved ?? (state?.registered ? state.email : null)
  async function press() {
    setBusy(true); setFailed(false)
    const r = await fetch('/api/plan-interest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: planInterestReason(reason) }) }).catch(() => null)
    const j = r?.ok ? await r.json().catch(() => null) as { email?: unknown } | null : null
    setBusy(false)
    if (j && typeof j.email === 'string') { setSaved(j.email); onSaved?.(j.email) } else setFailed(true)
  }
  return (
    <div className="mt-3 rounded-lg border border-black/40 bg-white px-4 py-3 text-left text-sm font-normal text-[#111]" data-testid="plan-interest" data-state={confirmed ? 'confirmed' : 'open'}>
      <h3 className="font-semibold">{PLAN_INTEREST_HEADING}</h3>
      {confirmed
        ? <p className="mt-1" role="status" data-testid="plan-interest-confirmed">{planInterestConfirmed(confirmed)}</p>
        : <>
          <p className="mt-1 text-[#555]" data-testid="plan-interest-line">{planInterestLine(state?.email)}</p>
          <button type="button" className="btn-primary btn-sm mt-2" disabled={busy} onClick={() => void press()}>{PLAN_INTEREST_BUTTON}</button>
          {failed && <p className="mt-2 text-[#555]" role="alert">{PLAN_INTEREST_FAILED}</p>}
        </>}
    </div>
  )
}
