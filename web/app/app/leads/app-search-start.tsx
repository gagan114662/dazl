'use client'
import { useEffect, useRef, useState } from 'react'
import { startRefusal, type StartRefusal } from '@/lib/scan/start-refusal'
import { offersPlanInterest, type PlanInterestState } from '@/lib/plan-interest-copy'
import TrialRefusalNotice from '../trial-refusal-notice'
import PlanInterestBox from '../plan-interest-box'
import Link from 'next/link'
import { Icon } from '../ui/icons'
import { takeIntroduction } from '@/lib/landing-intro'
import { WELCOME_HREF, WELCOME_SKIPPED_KEY } from '@/lib/welcome'
import { saveSearchDraft, takeSearchDraft } from '@/lib/search-draft'
import { offerLabel } from '@/lib/offer-line'

// The field a refusal's next step points at.
function focusField(field: 'offer' | 'query') { if (field === 'offer') open('/app/settings#account'); else document.getElementById('app-search-query')?.focus() }

// Loading the search's own page is a page load, outside the component (as the sign-in forms do).
function open(to: string) { window.location.assign(to) }
// A person who pressed "Skip for now" on the setup is not sent back to it during this visit.
function skippedWelcome(): boolean { try { return sessionStorage.getItem(WELCOME_SKIPPED_KEY) === '1' } catch { return false } }

// billing / planInterest / onPlanInterest: the page's own read of GET /api/usage, as every refusal on Leads uses. A
// refused search says its reason and carries its control (lib/scan/start-refusal.ts), as the removed form did.
// What you sell is not asked here (owner decision 2026-12-12): it is saved at sign-up and edited in Settings. The search
// sends the saved line; an account with none saved is sent to Settings to add it, never searched without one.
export const SELLS_SETTINGS_HREF = '/app/settings#account'
// sendToSetup: only Home passes it (lib/welcome.ts: "Where Home sends an account that has not said what it sells"). Leads
// shows its results, and its box only says what is missing and links to the setup: a person opening Leads stays on Leads.
export default function AppSearchStart({ billing, planInterest, onPlanInterest, sendToSetup = false }: { billing: boolean; planInterest: PlanInterestState | null; onPlanInterest: (next: PlanInterestState) => void; sendToSetup?: boolean }) {
  const [offer, setOffer] = useState('')
  const [example, setExample] = useState('')
  const [profile, setProfile] = useState<'loading' | 'ready' | 'failed'>('loading')
  const profileReady = profile === 'ready'
  useEffect(() => {
    if (profile !== 'loading') return
    let live = true
    void fetch('/api/settings/profile', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(saved => {
      if (!live) return
      // Only a successful read of an empty offer means this is a new seller.
      if (typeof saved?.sells !== 'string') { setProfile('failed'); return }
      // Never use a visitor's draft to overwrite a returning workspace.
      if (sendToSetup && saved.sells.trim().length >= 3) {
        try { takeIntroduction(sessionStorage) } catch { /* storage disabled */ }
      }
      // The prompt is a hint only. Never start a search or silently attach
      // constraints from a stored audience to a new brief.
      const previous = saved.buyer?.request ?? saved.buyer?.summary
      if (typeof previous === 'string' && previous.trim().length >= 3 && previous.length <= 120) setExample(previous.trim())
      setOffer(saved.sells.trim())
      setProfile('ready')
    }).catch(() => { if (live) setProfile('failed') })
    return () => { live = false }
  }, [profile, sendToSetup])
  const [query, setQuery] = useState('')
  // A request another page handed over (the leads page's widen action) is shown for the user to start; it never starts here.
  useEffect(() => {
    try {
      const draft = takeSearchDraft(sessionStorage)
      if (draft) queueMicrotask(() => setQuery(current => current || draft))
    } catch { /* storage disabled */ }
  }, [])
  const [reviewNeeded, setReviewNeeded] = useState(false)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState('')
  const [refused, setRefused] = useState<StartRefusal | null>(null)
  // A refusal's next step can leave this page (Settings, Leads, linking Google). What was typed is shown again on the next search box.
  useEffect(() => {
    if (!refused) return
    try { saveSearchDraft(sessionStorage, query) } catch { /* storage disabled */ }
  }, [refused, query])
  const needsOffer = profileReady && offer.length < 3
  // An account that has not said what it sells starts with the setup (website or introduction, suggested first search), from Home.
  useEffect(() => { if (needsOffer && sendToSetup && !skippedWelcome()) open(WELCOME_HREF) }, [needsOffer, sendToSetup])
  async function start(e: React.FormEvent) {
    e.preventDefault()
    if (submitting.current || reviewNeeded || !profileReady || needsOffer) return
    if (query.trim().length < 3) {
      setError('Describe the people or companies you want to find.')
      focusField('query')
      return
    }
    submitting.current = true
    setError(''); setRefused(null); setBusy(true)
    try { takeSearchDraft(sessionStorage) } catch { /* storage disabled */ }
    try {
      const r = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offer, query: query.trim() }) })
      const j = await r.json().catch(() => null)
      if (r.ok && typeof j?.job_id === 'string' && /^[0-9a-f]{24}$/.test(j.job_id)) { open(`/app/leads?job_id=${j.job_id}`); return }
      if (r.ok || !j || (r.status >= 500 && !j.error)) { setReviewNeeded(true); return }
      setRefused(startRefusal(r.status, j, billing))
    } catch { setReviewNeeded(true) } finally { submitting.current = false; setBusy(false) }
  }
  return (
    <div className="w-full">
      <form id="new-search" onSubmit={e => void start(e)} className="w-full" data-testid="app-search-start">
        <h1 id="app-search-heading" className="text-3xl sm:text-4xl font-bold tracking-tight mb-4"><label htmlFor="app-search-query">Who do you want to <span>reach?</span></label></h1>
        {sendToSetup && <p id="search-hint" className="search-hint">Find potential customers and see the evidence behind each match.</p>}
        <div className="search-scene">
          <div className="search-composer">
            {sendToSetup && <Icon name="search" className="composer-icon" />}
            <textarea id="app-search-query" aria-describedby={sendToSetup ? 'search-hint' : undefined} className="field w-full" rows={3} required minLength={3} maxLength={600} value={query} onChange={e => { setQuery(e.target.value); setError('') }} placeholder={example ? 'Try “' + example + '”' : 'Who’s a good fit? Add a role, location or buying signal.'}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.currentTarget.form?.requestSubmit()
                }
              }} />
            <div className="search-actions mt-3 flex flex-wrap items-center gap-3">
              {sendToSetup && profileReady && !needsOffer && <a className="search-offer" href={SELLS_SETTINGS_HREF} title={offer}>
                <Icon name="sliders" /><span><span className="sr-only">Edit what you sell. </span><span aria-hidden="true">Selling · </span>{offerLabel(offer)}</span>
              </a>}
              {query.length >= 480 && <small aria-live="polite">{600 - query.length} left</small>}
              {reviewNeeded ? <Link prefetch={false} className="btn-primary" href="/app/leads">Check Leads</Link> :
                <button className="btn-primary" disabled={busy || !profileReady || needsOffer} aria-keyshortcuts="Control+Enter Meta+Enter"
                  aria-busy={busy} title={busy ? 'Starting...' : 'Start search'}>
                  <span className={sendToSetup ? 'sr-only' : undefined}>{busy ? 'Starting...' : 'Start search'}</span>
                  {sendToSetup && <Icon name="arrow" />}
                </button>}
              {profile === 'failed' && <p className="text-sm" role="alert">Could not load what you sell. <button type="button" className="underline underline-offset-2" onClick={() => setProfile('loading')}>Try again</button></p>}
              {needsOffer && <p className="text-sm" role="status" data-testid="needs-offer">First tell dazl what you sell. <a className="underline underline-offset-2" href={WELCOME_HREF}>Set it up</a></p>}
            </div>
          </div>
        </div>
        {reviewNeeded && <p role="alert" className="text-sm mt-3">We couldn’t confirm whether this search started. Check Leads before starting another one.</p>}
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
