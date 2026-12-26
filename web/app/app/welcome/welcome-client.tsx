'use client'
import { SEARCH_WORKSPACE_HEADER } from '@/lib/search-entry'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Icon } from '../ui/icons'
import { takeIntroduction } from '@/lib/landing-intro'
import { firstName, firstSearchBrief, introductionLength, readFailure, savedWelcomeBuyer, sellerInput, welcomeAudience, welcomeBuyer, welcomeQuery, welcomeRead, welcomeSearch, WELCOME_SKIPPED_KEY, type WelcomeRead } from '@/lib/welcome'
import { normalizeWebsite } from '@/lib/onboarding'
import { INTRODUCTION_MAX, OFFER_LINE_MAX } from '@/lib/offer-line'
import { saveSearchDraft, takeSearchDraft } from '@/lib/search-draft'
import { startRefusal } from '@/lib/scan/start-refusal'
import PlanInterestBox from '../plan-interest-box'
import { planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import TrialRefusalNotice from '../trial-refusal-notice'
import { SearchPill } from '../search-pill'
import { submitPillSearch } from '../submit-pill-search'
import { typedFirstSearch } from './typed-first-search'

type Step = 'site' | 'reading' | 'review' | 'starting' | 'unconfirmed'
function go(to: string) { window.location.assign(to) }
async function readProfile() {
  const response = await fetch('/api/settings/profile', { cache: 'no-store', signal: AbortSignal.timeout(10000) })
  return response.ok ? response.json() : null
}

export default function WelcomeClient() {
  const active = useRef(false)
  const previewHeading = useRef<HTMLHeadingElement>(null)
  const [name, setName] = useState('')
  const [step, setStep] = useState<Step>('site')
  const [input, setInput] = useState('')
  const [read, setRead] = useState<WelcomeRead | null>(null)
  const [query, setQuery] = useState('')
  const [explicit, setExplicit] = useState(false)
  const [savedWebsite, setSavedWebsite] = useState('')
  const [workspace, setWorkspace] = useState<string | null>(null)
  const [reviewedWorkspace, setReviewedWorkspace] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [keep, setKeep] = useState({ signals: false, exclude: false })
  const [error, setError] = useState('')
  const [manual, setManual] = useState(false)
  const [seconds, setSeconds] = useState(0)
  const [failure, setRefused] = useState<{ status: number; body: unknown } | null>(null)
  const [billing, setBilling] = useState(false)
  const [interest, setInterest] = useState<PlanInterestState | null>(null)
  useEffect(() => {
    // Prefill only. The seller still chooses whether to request a suggestion.
    try {
      const draft = takeIntroduction(sessionStorage)
      if (draft) queueMicrotask(() => setInput(current => current || draft))
    } catch { /* storage disabled */ }
  }, [])
  useEffect(() => { void fetch('/api/usage').then(r => r.ok ? r.json() : null).then(j => { if (j) { setBilling(j.billing_available === true); setInterest(planInterestState(j)) } }).catch(() => {}) }, [])

  useEffect(() => {
    void readProfile().then(profile => {
      if (typeof profile?.website === 'string') setSavedWebsite(profile.website)
      if (typeof profile?.workspace_id === 'string' && profile.workspace_id) setWorkspace(profile.workspace_id)
    }).catch(() => {})
  }, [])
  useEffect(() => { void fetch('/api/auth/email').then(r => r.ok ? r.json() : null).then(j => setName(firstName(j?.name))).catch(() => {}) }, [])
  useEffect(() => {
    if (step !== 'reading' && step !== 'starting') return
    const started = Date.now()
    const t = setInterval(() => setSeconds(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(t)
  }, [step])

  useEffect(() => {
    if (step === 'review') previewHeading.current?.focus({ preventScroll: true })
  }, [step])
  const working = step === 'reading' || step === 'starting'
  const seller = sellerInput(input)
  const typed = 'description' in seller
  const length = introductionLength(input)
  // Usage can finish after the scan request. Always use the current billing state.
  const refused = failure && startRefusal(failure.status, failure.body, billing)
  const message = refused?.notice === 'text' ? refused.text : error
  const refusalAction = refused?.notice === 'text' ? refused.action : undefined
  const showInterest = refusalAction === null
  const followLink = refusalAction && 'href' in refusalAction ? refusalAction : null
  const audience = read && welcomeAudience(read)
  const changed = read && !explicit && welcomeSearch(query) !== welcomeQuery(read)

  async function infer(e: React.FormEvent) {
    e.preventDefault()
    if (step !== 'site' || manual || active.current) return
    if ('error' in seller) { setError(seller.error); return }
    const entered = typed ? typedFirstSearch(seller.description) : null
    if (entered) {
      if ('error' in entered) { setError(entered.error); return }
      active.current = true
      try {
        const scope = workspace ?? (await readProfile())?.workspace_id
        if (typeof scope !== 'string' || !scope) throw new Error('Workspace unconfirmed')
        setReviewedWorkspace(scope)
      } catch {
        setError('Could not confirm your workspace. Try reviewing the search again.'); return
      } finally { active.current = false }
      setError(''); setRefused(null); setExplicit(true); setRead(entered.read); setQuery(entered.query)
      setEditing(false); setKeep({ signals: false, exclude: false }); setStep('review')
      return
    }
    active.current = true
    setError(''); setRefused(null); setSeconds(0); setStep('reading')
    try {
      const r = await fetch('/api/scan/icp-from-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(seller) })
      const j = await r.json().catch(() => null)
      const draft = r.ok ? welcomeRead(j) : null
      const suggested = draft && welcomeQuery(draft)
      if (!draft || !suggested || suggested.length < 3) {
        const pending = j?.error === 'accounting_pending'
        const unavailable = j?.error === 'draft_unavailable' || j?.free === true
        const limited = ['spend_limit', 'model_unpriced', 'spend_unavailable'].includes(j?.error)
        if (pending || limited || unavailable || j?.trial === 'read_failed') {
          setManual(true)
          setError(pending ? 'Your last request may have been billed. Suggestions are paused while we confirm the cost.'
            : limited || j?.trial === 'read_failed' ? readFailure(r.status, j)
            : 'Suggestions are unavailable right now. You can still set up your business profile manually.')
          setStep('site'); return
        }
        const reason = r.status === 429 ? 'Too many attempts. Please wait before trying again.'
          : r.ok ? 'I couldn’t work out who might buy from you. Try one sentence about the service or product you offer.'
          : typed ? 'I couldn’t suggest customers just now. Try again later or use your website.' : readFailure(r.status, j)
        setError(reason); setStep('site'); return
      }
      const source = typed ? '' : normalizeWebsite(draft.source || seller.url)
      if (source.length > 200) { setError('That website address is too long to save. Try the homepage or describe your business.'); setStep('site'); return }
      const scope = r.headers.get(SEARCH_WORKSPACE_HEADER)
      if (!scope) { setError('Could not confirm your workspace. Try reviewing the search again.'); setStep('site'); return }
      setRead(typed ? { ...draft, sells: seller.description.length <= OFFER_LINE_MAX ? seller.description : draft.sells, source } : { ...draft, source })
      setReviewedWorkspace(scope); setExplicit(false); setQuery(suggested); setEditing(false); setKeep({ signals: false, exclude: false }); setStep('review')
    } catch { setError('Could not reach dazl. Your introduction is still here.'); setStep('site') }
    finally { active.current = false }
  }

  function checkLeads() {
    setError('Your profile is saved. The search may have started. Check Leads before starting another one.')
    setStep('unconfirmed')
  }

  async function finish() {
    if (step !== 'review' || !read || active.current || !reviewedWorkspace) return
    const search = welcomeSearch(query)
    if (search.length < 3) { setError('Use at least three characters for the search.'); return }
    const brief = firstSearchBrief(read, search, keep)
    if (!brief) { setError('Your search and filters exceed 600 characters. Shorten the search or remove a filter to continue.'); return }
    active.current = true
    setError(''); setRefused(null); setSeconds(0); setStep('starting')
    const { sells, source } = read
    try { takeSearchDraft(sessionStorage, reviewedWorkspace) } catch { /* storage disabled */ }
    let saved = false
    try {
      const profile = { sells, website: source, buyer: welcomeBuyer(read, search, keep) }
      const headers = { 'content-type': 'application/json', [SEARCH_WORKSPACE_HEADER]: reviewedWorkspace }
      const save = await fetch('/api/settings/profile', { method: 'POST', headers, body: JSON.stringify(profile) })
      const result = await save.json().catch(() => null)
      if (save.status === 409 && result?.error === 'workspace_changed') {
        setRefused({ status: save.status, body: result }); setStep('review'); return
      }
      if (!save.ok || result?.ok !== true || result.sells !== sells || result.website !== source || !savedWelcomeBuyer(result.buyer, profile.buyer)) {
        setError(save.status === 403 ? 'You need permission to edit this business profile.' : 'I couldn’t confirm your profile was saved. No search started.')
        setStep('review'); return
      }
      saved = true
      window.dispatchEvent(new Event('profile-updated'))
      // Send the confirmed audience separately from the reviewed filters. A place or title
      // in an exclusion must never steer the existing search engine toward that buyer.
      const body = { offer: sells, query: search, icp: profile.buyer, reviewed: true as const }
      if (explicit) {
        const answer = await submitPillSearch(body, reviewedWorkspace)
        if (answer.kind === 'started') { go(`/app?job_id=${answer.job}`); return }
        if (answer.kind === 'unconfirmed') return checkLeads()
        setRefused({ status: answer.status, body: answer.answer })
      } else {
        const res = await fetch('/api/scan', { method: 'POST', headers, body: JSON.stringify(body) })
        const j = await res.json().catch(() => null)
        if (res.ok && typeof j?.job_id === 'string' && /^[0-9a-f]{24}$/.test(j.job_id)) { go(`/app/leads?job_id=${j.job_id}`); return }
        if (!j || res.ok || (res.status >= 500 && !j.error)) return checkLeads()
        setRefused({ status: res.status, body: j })
      }
      // The next step can lead to another page: its search box shows this search again.
      try { saveSearchDraft(sessionStorage, reviewedWorkspace, search) } catch { /* storage disabled */ }
    } catch {
      if (saved) return checkLeads()
      setError('I couldn’t confirm your profile was saved. No search started.')
    } finally { active.current = false }
    setStep('review')
  }
  function skip() { try { sessionStorage.setItem(WELCOME_SKIPPED_KEY, '1') } catch { /* asked again next visit */ } go('/app/settings#account') }

  const suggesting = step === 'site' && !manual
  const nextLabel = manual ? 'Set up manually' : suggesting ? 'Review first search' : explicit ? 'Start search' : 'Find my first leads'
  const nextAction = (
    <button className="btn-primary goal-submit" type={suggesting ? 'submit' : 'button'}
      aria-keyshortcuts={suggesting ? 'Control+Enter Meta+Enter' : undefined}
      onClick={manual ? skip : step === 'review' ? finish : undefined} data-testid="welcome-next">
      {nextLabel}
      <Icon name="arrow" className={suggesting ? 'search-pill-arrow' : undefined} />
    </button>
  )
  return (
    <div className="goal-entry welcome mx-auto w-full [overflow-wrap:anywhere]" data-onboarding data-testid="welcome" data-step={step}>
      <div className="welcome-top">
        <span className="workspace-brand">dazl<span aria-hidden="true">✳</span></span>
        <span className="welcome-step">Step {step === 'site' || step === 'reading' ? '1' : '2'} of 2</span>
      </div>
      {step === 'site' && <form onSubmit={e => void infer(e)} id="welcome-form">
        {name && <p className="welcome-greeting">Hi {name}</p>}
        <h1>Who do you want to <span>reach?</span></h1>
        <p className="welcome-sub" id="welcome-hint">Tell dazl what you sell and who to find in one sentence. You can also describe your business or enter its website for suggestions.</p>
        <label htmlFor="welcome-site" className="sr-only">What you sell and who to find, or your website</label>
        <SearchPill field={{ id: 'welcome-site', value: input, autoComplete: 'off', 'aria-describedby': 'welcome-hint welcome-count',
          onChange: e => { setInput(e.target.value); setError(''); setManual(false) }, placeholder: 'I sell payroll software; find accounting firms.' }}>
          {suggesting && nextAction}
        </SearchPill>
        <p id="welcome-count" className="text-sm mt-2" data-testid="welcome-count">{length !== null && `${length} / ${INTRODUCTION_MAX}${length > INTRODUCTION_MAX ? ` (${length - INTRODUCTION_MAX} too many)` : ''}`}</p>
      </form>}
      {working && <div role="status" data-testid="welcome-working">
        <h1>{step === 'starting' ? 'Starting your first search' : typed ? 'Finding your audience' : 'Reading your website'}</h1>
        <p className="welcome-sub">{step === 'reading' ? 'Next, review your suggested search.' : explicit ? 'Opening your search on Home.' : 'Opening Leads.'} {seconds >= 10 && <span>Still working…</span>}</p>
        <div className="welcome-progress" aria-hidden="true" />
      </div>}
      {step === 'review' && read && <section aria-labelledby="welcome-review">
        <h1 ref={previewHeading} tabIndex={-1} id="welcome-review">Your first <span>search</span></h1>
        <div className="welcome-business"><Icon name={typed ? 'spark' : 'link'} /><div>
          <span>What you sell</span><p>{read.sells}</p>
        </div><button type="button" onClick={() => { setError(''); setRefused(null); setStep('site') }}>Change<span className="sr-only"> introduction</span></button></div>
        <div className="welcome-preview">
          {editing ? <><label htmlFor="welcome-query" className="block font-semibold mb-2">First search</label>
            <textarea id="welcome-query" className="field w-full" rows={4} value={query} maxLength={600} autoFocus onChange={e => { setQuery(e.target.value); setError(''); setRefused(null)
              if (welcomeSearch(e.target.value) === welcomeQuery(read)) setKeep({ signals: false, exclude: false }) }} /></>
            : <><div className="welcome-customer">{explicit || changed ? 'Your audience' : 'Suggested audience'}</div><p className="welcome-audience" data-testid="welcome-audience">{explicit || changed || !audience ? query : audience.buyers}</p></>}
          {changed && (read.signals.length > 0 || read.exclude.length > 0) && <fieldset className="welcome-options">
            <legend>Keep any of these filters?</legend>
            {(['signals', 'exclude'] as const).map(key => read[key].length > 0 && <label key={key}>
              <input type="checkbox" checked={keep[key]} onChange={e => {
                setKeep({ ...keep, [key]: e.target.checked }); setError(''); setRefused(null)
              }} />
              <span><strong>{key === 'signals' ? 'Look for' : 'Exclude'}</strong> {read[key].join(' · ')}</span>
            </label>)}
          </fieldset>}
          {!changed && <>
            {!editing && audience?.rows.map(row => <div key={row.label} className="welcome-criteria"><strong>{row.label}</strong><span>{row.text}</span></div>)}
            {read.summary && read.summary !== read.sells && read.summary !== query.trim() && <p className="welcome-summary" data-testid="welcome-summary">{read.summary}</p>}
            {read.signals.length > 0 && <div className="welcome-criteria"><strong>Look for</strong><span>{read.signals.join(' · ')}</span></div>}
            {read.exclude.length > 0 && <div className="welcome-criteria"><strong>Exclude</strong><span>{read.exclude.join(' · ')}</span></div>}
          </>}
          <div className="welcome-links">
            <button type="button" onClick={() => setEditing(v => !v)}>{editing ? 'Done editing' : 'Edit search'}</button>
            {changed && <button type="button" onClick={() => {
              setQuery(welcomeQuery(read) ?? ''); setKeep({ signals: false, exclude: false })
              setError(''); setRefused(null); setEditing(false)
            }}>Restore suggestion</button>}
          </div>
        </div>
        {typed && savedWebsite && <p className="text-sm text-[var(--ink-2)] mt-4">Your introduction will replace your saved website, {savedWebsite}.</p>}
      </section>}
      {step === 'unconfirmed' && <h1>Check your leads</h1>}
      {message && <p role="alert" className="text-sm mt-4" data-testid="welcome-error">{message}</p>}
      {step === 'unconfirmed' && <Link prefetch={false} className="btn-ghost mt-4 inline-flex" href="/app/leads">Check Leads</Link>}
      {followLink && <Link prefetch={false} className="btn-ghost mt-4 inline-flex" href={followLink.href}>{followLink.label}</Link>}
      {showInterest && <PlanInterestBox show state={interest} reason={refused?.reason} onChange={setInterest} />}
      {refused?.notice === 'trial' && <div className="mt-4" data-testid="trial-refusal"><p className="text-sm mb-2">Your profile is saved. One more step before the first search:</p><TrialRefusalNotice reason={refused.reason} billing={billing} planInterest={interest} onPlanInterest={setInterest} /></div>}
      {!working && step !== 'unconfirmed' && !followLink && !showInterest && <div className="welcome-actions">
        {step === 'site' && !manual && <button type="button" className="mr-auto min-h-11 text-sm text-[var(--ink-2)] underline underline-offset-4" onClick={skip} data-testid="welcome-skip">Skip for now</button>}
        {!suggesting && nextAction}
      </div>}
    </div>
  )
}
