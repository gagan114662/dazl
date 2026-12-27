'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { SEARCH_WORKSPACE_HEADER, WORKSPACE_SWITCHED_KEY } from '@/lib/search-entry'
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
import HomeSearchResults from '../home-search-results'
import { SearchPill } from '../search-pill'
import { isSearchJob, submitPillSearch } from '../submit-pill-search'

// The field a refusal's next step points at.
function focusField(field: 'offer' | 'query') { if (field === 'offer') open('/app/settings#account'); else document.getElementById('app-search-query')?.focus() }

// Loading the search's own page is a page load, outside the component (as the sign-in forms do).
function open(to: string) { window.location.assign(to) }
function showJob(next: string | null) {
  const url = new URL(location.href)
  if (next) {
    url.searchParams.set('job_id', next)
    if (url.hash === '#new-search') url.hash = ''
  } else url.searchParams.delete('job_id')
  window.history.replaceState(null, '', url)
}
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
  const [query, setQuery] = useState('')
  const [workspacePending, setWorkspacePending] = useState(false)
  const workspaceCheck = useRef<AbortController | null>(null)
  const [example, setExample] = useState('')
  const [profile, setProfile] = useState<'loading' | 'ready' | 'failed'>('loading')
  const profileReady = profile === 'ready'
  const scope = useRef<string | null>(null)
  const generation = useRef({ id: 0 })
  const [profileRevision, reloadProfile] = useState(0)
  useEffect(() => {
    if (profile !== 'loading') return
    const current = generation.current.id
    const controller = new AbortController()
    void fetch('/api/settings/profile', { cache: 'no-store', signal: controller.signal }).then(r => r.ok ? r.json() : null).then(saved => {
      if (controller.signal.aborted || current !== generation.current.id) return
      // Only a successful read of an empty offer means this is a new seller.
      if (typeof saved?.sells !== 'string' || typeof saved.workspace_id !== 'string' || !saved.workspace_id) { setProfile('failed'); return }
      scope.current = saved.workspace_id
      try {
        const draft = takeSearchDraft(sessionStorage, scope.current)
        if (draft) setQuery(current => current || draft)
      } catch { /* storage disabled */ }
      setWorkspacePending(false)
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
    }).catch(() => { if (!controller.signal.aborted && current === generation.current.id) setProfile('failed') })
    return () => controller.abort()
  }, [profile, profileRevision, sendToSetup])
  const id = useSearchParams()?.get('job_id')
  const job = sendToSetup && isSearchJob(id) ? id : null
  const [jobQuery, setJobQuery] = useState<{ job: string; text: string } | null>(null)
  const readJobQuery = useCallback((text: string) => { if (job) setJobQuery({ job, text }) }, [job])
  const [reviewNeeded, setReviewNeeded] = useState(false)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState('')
  const [refused, setRefused] = useState<StartRefusal | null>(null)
  const invalidateWorkspace = useCallback(() => {
    generation.current.id++
    workspaceCheck.current?.abort()
    workspaceCheck.current = null
    scope.current = null
    submitting.current = false
    if (sendToSetup) showJob(null)
    setQuery(''); setJobQuery(null); setOffer(''); setExample(''); setBusy(false)
    setError(''); setRefused(null); setReviewNeeded(false)
    setProfile('loading'); reloadProfile(n => n + 1)
  }, [sendToSetup])
  const recheckWorkspace = useCallback(async () => {
    if (!scope.current) return
    workspaceCheck.current?.abort()
    const controller = new AbortController()
    workspaceCheck.current = controller
    setWorkspacePending(true)
    try {
      const response = await fetch('/api/workspace', { cache: 'no-store', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) })
      const currentScope = response.ok ? (await response.json())?.current?.tenant_id : null
      if (controller.signal.aborted || typeof currentScope !== 'string' || !currentScope) return
      if (currentScope !== scope.current) invalidateWorkspace()
      else setWorkspacePending(false)
    } catch { /* Keep the draft, but do not start until its workspace can be confirmed. */ }
    finally { if (workspaceCheck.current === controller) workspaceCheck.current = null }
  }, [invalidateWorkspace])
  useEffect(() => {
    if (!sendToSetup) return
    const switched = (event: StorageEvent) => { if (event.key === WORKSPACE_SWITCHED_KEY) invalidateWorkspace() }
    const visible = () => { if (document.visibilityState === 'visible') void recheckWorkspace() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) visible() }
    window.addEventListener('storage', switched)
    window.addEventListener('pageshow', restored)
    document.addEventListener('visibilitychange', visible)
    const epoch = generation.current
    return () => {
      epoch.id++
      workspaceCheck.current?.abort()
      window.removeEventListener('storage', switched)
      window.removeEventListener('pageshow', restored)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [invalidateWorkspace, recheckWorkspace, sendToSetup])
  // A refusal's next step can leave this page (Settings, Leads, linking Google). What was typed is shown again on the next search box.
  useEffect(() => {
    if (!refused) return
    try { saveSearchDraft(sessionStorage, scope.current, query) } catch { /* storage disabled */ }
  }, [refused, query])
  const needsOffer = profileReady && offer.length < 3
  // An account that has not said what it sells starts with the setup (website or introduction, suggested first search), from Home.
  useEffect(() => { if (needsOffer && sendToSetup && !skippedWelcome()) open(WELCOME_HREF) }, [needsOffer, sendToSetup])
  async function start(e: React.FormEvent) {
    e.preventDefault()
    const workspace = scope.current
    if (submitting.current || reviewNeeded || !profileReady || needsOffer || job || workspacePending || workspaceCheck.current || !workspace) return
    const current = generation.current.id
    if (query.trim().length < 3) {
      setError('Describe the people or companies you want to find.')
      focusField('query')
      return
    }
    submitting.current = true
    setError(''); setRefused(null); setBusy(true)
    try { takeSearchDraft(sessionStorage, workspace) } catch { /* storage disabled */ }
    try {
      const body = { offer, query: query.trim() }
      if (sendToSetup) {
        const answer = await submitPillSearch(body, workspace)
        if (current !== generation.current.id) return
        if (answer.kind === 'started') { setQuery(''); showJob(answer.job) }
        else if (answer.kind === 'unconfirmed') setReviewNeeded(true)
        else if (answer.status === 409 && answer.answer?.error === 'workspace_changed') {
          invalidateWorkspace()
          setRefused(startRefusal(answer.status, answer.answer, billing))
        }
        else setRefused(startRefusal(answer.status, answer.answer, billing))
        return
      }
      const r = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json', [SEARCH_WORKSPACE_HEADER]: workspace }, body: JSON.stringify(body) })
      const j = await r.json().catch(() => null)
      if (current !== generation.current.id) return
      if (r.status === 409 && j?.error === 'workspace_changed') invalidateWorkspace()
      if (r.ok && isSearchJob(j?.job_id)) { open(`/app/leads?job_id=${j.job_id}`); return }
      if (r.ok || !j || (r.status >= 500 && !j.error)) { setReviewNeeded(true); return }
      setRefused(startRefusal(r.status, j, billing))
    } catch { if (current === generation.current.id) setReviewNeeded(true) } finally {
      if (current === generation.current.id) { submitting.current = false; setBusy(false) }
    }
  }
  const field = {
    id: 'app-search-query', 'aria-describedby': sendToSetup ? 'search-hint' : undefined,
    readOnly: !!job || (sendToSetup && (busy || reviewNeeded)), required: true, minLength: 3, maxLength: 600,
    value: job ? (jobQuery?.job === job ? jobQuery.text : '') : query,
    onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => { setQuery(e.target.value); setError('') },
    placeholder: job ? 'Reading the request for this search…' : example ? 'Try “' + example + '”' : 'Who’s a good fit? Add a role, location or buying signal.',
  }
  const controls = <>
    {sendToSetup && profileReady && !needsOffer && <a className="search-offer" href={SELLS_SETTINGS_HREF} title={offer}>
      <Icon name="sliders" /><span><span className="sr-only">Edit what you sell. </span><span aria-hidden="true">Selling · </span>{offerLabel(offer)}</span>
    </a>}
    {!job && query.length >= 480 && <small aria-live="polite">{600 - query.length} left</small>}
    {!job && (reviewNeeded ? <Link prefetch={false} className="btn-primary" href="/app/leads">Check Leads</Link> :
      <button className="btn-primary" disabled={busy || !profileReady || needsOffer || workspacePending} aria-keyshortcuts="Control+Enter Meta+Enter" aria-busy={busy}>
        {busy ? 'Starting…' : 'Start search'}
        {sendToSetup && !busy && <Icon name="arrow" className="search-pill-arrow" />}
      </button>)}
    {workspacePending && profileReady && <p className="text-sm" role="status">Waiting to confirm your workspace. <button type="button" className="underline underline-offset-2" onClick={() => void recheckWorkspace()}>Check workspace</button></p>}
    {profile === 'failed' && <p className="text-sm" role="alert">Could not load what you sell. <button type="button" className="min-h-11 underline underline-offset-2" onClick={() => setProfile('loading')}>Try again</button></p>}
    {needsOffer && <p className="text-sm" role="status" data-testid="needs-offer">First tell dazl what you sell. <a className="underline underline-offset-2" href={WELCOME_HREF}>Set it up</a></p>}
  </>
  return (
    <div className="w-full">
      <form id="new-search" onSubmit={e => void start(e)} className="w-full" data-testid="app-search-start">
        <h1 id="app-search-heading" className="text-3xl sm:text-4xl font-bold tracking-tight mb-4"><label htmlFor="app-search-query">Who do you want to <span>reach?</span></label></h1>
        {sendToSetup && <p id="search-hint" className="search-hint">Find potential customers and see the evidence behind each match.</p>}
        {sendToSetup ? <SearchPill field={field}>{controls}</SearchPill> :
          <div className="search-scene"><div className="search-composer">
            <textarea {...field} className="field w-full" rows={3} onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
            }} />
            <div className="search-actions mt-3 flex flex-wrap items-center gap-3">{controls}</div>
          </div></div>}
        {reviewNeeded && <p role="alert" className="text-sm mt-3">We couldn’t confirm whether this search started. Check Leads before starting another one.</p>}
        {error && <p role="alert" className="text-sm mt-2">{error}</p>}
      </form>
      {job && profileReady && <HomeSearchResults key={job} job={job} onQuery={readJobQuery} onDenied={recheckWorkspace} onNewSearch={() => {
        showJob(null); setQuery(''); setJobQuery(null); focusField('query')
      }} />}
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
