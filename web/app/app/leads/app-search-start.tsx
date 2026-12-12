'use client'
import { useEffect, useRef, useState } from 'react'
import { startRefusal, type StartRefusal } from '@/lib/scan/start-refusal'
import { offersPlanInterest, type PlanInterestState } from '@/lib/plan-interest-copy'
import TrialRefusalNotice from '../trial-refusal-notice'
import PlanInterestBox from '../plan-interest-box'

// The search box for a place where the home page site is not in front of this app (staging, previews, a local run:
// lib/search-entry.ts homeFormPresent). Production never renders it: there the home page's form is the only one. What
// you sell and one sentence, sent to the same POST /api/scan as the home page sends them (offer and query: a search
// with no offer is refused for an account that has none saved), then the search's own page.
// The field a refusal's next step points at.
function focusField(field: 'offer' | 'query') { document.getElementById(field === 'offer' ? 'app-search-offer' : 'app-search-query')?.focus() }

// Loading the search's own page is a page load, outside the component (as the sign-in forms do).
function open(to: string) { window.location.assign(to) }

// billing / planInterest / onPlanInterest: the page's own read of GET /api/usage, as every refusal on Leads uses. A
// refused search says its reason and carries its control (lib/scan/start-refusal.ts), as the removed form did.
export default function AppSearchStart({ billing, planInterest, onPlanInterest }: { billing: boolean; planInterest: PlanInterestState | null; onPlanInterest: (next: PlanInterestState) => void }) {
  const [offer, setOffer] = useState('')
  const editedOffer = useRef(false)
  const [profileReady, setProfileReady] = useState(false)
  const [savedMessage, setSavedMessage] = useState('')
  useEffect(() => {
    let live = true
    void fetch('/api/settings/profile', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(profile => {
      if (live && !editedOffer.current && typeof profile?.sells === 'string') setOffer(profile.sells)
    }).catch(() => {}).finally(() => { if (live) setProfileReady(true) })
    return () => { live = false }
  }, [])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState('')
  const [refused, setRefused] = useState<StartRefusal | null>(null)
  async function persistOffer() {
    const sells = offer.trim()
    if (sells.length < 3 || sells.length > 150) throw new Error('Describe what you sell in 3 to 150 characters.')
    const response = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sells }) })
    if (!response.ok) throw new Error(response.status === 403 ? 'You need permission to edit this business profile.' : 'Could not save what you sell. Try again.')
    const readback = await fetch('/api/settings/profile', { cache: 'no-store' })
    const saved = readback.ok ? await readback.json().catch(() => null) : null
    if (saved?.sells !== sells) throw new Error('Could not confirm your saved business profile. Refresh and try again.')
    window.dispatchEvent(new Event('profile-updated'))
    setSavedMessage('Saved to your business profile.')
    return sells
  }
  async function saveOffer() {
    if (submitting.current || !profileReady) return
    submitting.current = true; setBusy(true); setError(''); setSavedMessage('')
    try { await persistOffer() } catch (e) { setError(e instanceof Error && !(e instanceof TypeError) ? e.message : 'Could not save what you sell. Try again.') }
    finally { submitting.current = false; setBusy(false) }
  }
  async function start(e: React.FormEvent) {
    e.preventDefault()
    if (submitting.current || !profileReady) return
    submitting.current = true
    setError(''); setRefused(null); setBusy(true)
    try {
      const savedOffer = await persistOffer()
      const r = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offer: savedOffer, query: query.trim() }) })
      const j = await r.json().catch(() => ({}))
      if (r.ok && typeof j.job_id === 'string' && /^[0-9a-f]{24}$/.test(j.job_id)) { open(`/app/leads?job_id=${j.job_id}`); return }
      setRefused(startRefusal(r.status, j, billing))
    } catch (e) { setError(e instanceof Error && !(e instanceof TypeError) ? e.message : 'Could not reach the server. Check your connection and try again.') } finally { submitting.current = false; setBusy(false) }
  }
  return (
    <div className="w-full">
      <form id="new-search" onSubmit={e => void start(e)} className="w-full" data-testid="app-search-start">
        <p className="text-sm font-semibold mb-2">New search</p>
        <label htmlFor="app-search-offer" className="block text-sm mb-1">What you sell</label>
        <input id="app-search-offer" className="field w-full mb-3" required minLength={3} maxLength={150} disabled={busy} value={offer} onChange={e => { editedOffer.current = true; setOffer(e.target.value); setSavedMessage('') }} placeholder="Booking software for clinics" />
        <div className="flex flex-wrap items-center gap-2 mb-3">
          <button type="button" className="btn-ghost btn-sm" disabled={busy || !profileReady || offer.trim().length < 3} onClick={() => void saveOffer()}>Save what you sell</button>
          {savedMessage && <span className="text-xs text-[var(--ink-2)]" role="status">{savedMessage}</span>}
        </div>
        <label htmlFor="app-search-query" className="block text-sm mb-1">Who you want to reach</label>
        <div className="flex flex-wrap gap-2">
          <textarea id="app-search-query" className="field flex-1 min-w-0" rows={2} required minLength={3} maxLength={600} value={query} onChange={e => setQuery(e.target.value)} placeholder="Who buys what you sell, and the sign they need it" />
          <button className="btn-primary btn-sm self-start" disabled={busy || !profileReady}>{busy ? 'Starting...' : 'Start search'}</button>
        </div>
        {error && <p role="alert" className="text-sm mt-2">{error}</p>}
      </form>
      {/* Outside the form: the notice's password step is a form of its own, and a button in here must not start the search again. */}
      {refused?.notice === 'trial' && <div className="mt-3" data-testid="trial-refusal"><TrialRefusalNotice reason={refused.reason} billing={billing} planInterest={planInterest} onPlanInterest={onPlanInterest} /></div>}
      {refused?.notice === 'text' && <div className="mt-2" data-testid="search-refused">
        <p role="alert" className="text-sm">{refused.text}</p>
        {refused.action && ('href' in refused.action
          ? <a className="btn-ghost btn-sm mt-2 inline-flex" href={refused.action.href}>{refused.action.label}</a>
          : <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => focusField(refused.action && 'focus' in refused.action ? refused.action.focus : 'query')}>{refused.action.label}</button>)}
        <PlanInterestBox show={offersPlanInterest(refused.text, billing)} state={planInterest} reason={refused.reason} onChange={onPlanInterest} />
      </div>}
    </div>
  )
}
