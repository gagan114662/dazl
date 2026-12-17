'use client'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { takeIntroduction } from '@/lib/landing-intro'
import { firstName, firstSearchBrief, readFailure, savedWelcomeBuyer, sellerInput, welcomeBuyer, welcomeQuery, welcomeRead, welcomeSearch, WELCOME_SKIPPED_KEY, type WelcomeRead } from '@/lib/welcome'
import { normalizeWebsite } from '@/lib/onboarding'
import { startRefusal } from '@/lib/scan/start-refusal'
import PlanInterestBox from '../plan-interest-box'
import { planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import TrialRefusalNotice from '../trial-refusal-notice'

type Step = 'site' | 'reading' | 'review' | 'starting' | 'unconfirmed'
function go(to: string) { window.location.assign(to) }

export default function WelcomeClient() {
  const active = useRef(false)
  const [name, setName] = useState('')
  const [step, setStep] = useState<Step>('site')
  const [input, setInput] = useState('')
  const [read, setRead] = useState<WelcomeRead | null>(null)
  const [query, setQuery] = useState('')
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

  useEffect(() => { void fetch('/api/auth/email').then(r => r.ok ? r.json() : null).then(j => setName(firstName(j?.name))).catch(() => {}) }, [])
  useEffect(() => {
    if (step !== 'reading' && step !== 'starting') return
    const started = Date.now()
    const t = setInterval(() => setSeconds(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(t)
  }, [step])

  const working = step === 'reading' || step === 'starting'
  const seller = sellerInput(input)
  const typed = 'description' in seller
  // Usage can finish after the scan request. Always use the current billing state.
  const refused = failure && startRefusal(failure.status, failure.body, billing)
  const message = refused?.notice === 'text' ? refused.text : error
  const refusalAction = refused?.notice === 'text' ? refused.action : undefined
  const showInterest = refusalAction === null
  const followLink = refusalAction && 'href' in refusalAction ? refusalAction : null
  const changed = read && welcomeSearch(query) !== welcomeQuery(read)

  async function infer(e: React.FormEvent) {
    e.preventDefault()
    if (step !== 'site' || manual || active.current) return
    if ('error' in seller) { setError(seller.error); return }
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
      setRead(typed ? { ...draft, sells: seller.description, source } : { ...draft, source })
      setQuery(suggested); setEditing(false); setKeep({ signals: false, exclude: false }); setStep('review')
    } catch { setError('Could not reach dazl. Your introduction is still here.'); setStep('site') }
    finally { active.current = false }
  }

  function checkLeads() {
    setError('Your profile is saved. The search may have started. Check Leads before starting another one.')
    setStep('unconfirmed')
  }

  async function finish() {
    if (step !== 'review' || !read || active.current) return
    const search = welcomeSearch(query)
    if (search.length < 3) { setError('Use at least three characters for the search.'); return }
    const brief = firstSearchBrief(read, search, keep)
    if (!brief) { setError('Your search and filters exceed 600 characters. Shorten the search or remove a filter to continue.'); return }
    active.current = true
    setError(''); setRefused(null); setSeconds(0); setStep('starting')
    const { sells, source } = read
    let saved = false
    try {
      const profile = { sells, website: source, buyer: welcomeBuyer(read, search, keep) }
      const save = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) })
      const result = await save.json().catch(() => null)
      if (!save.ok || result?.ok !== true || result.sells !== sells || result.website !== source || !savedWelcomeBuyer(result.buyer, profile.buyer)) {
        setError(save.status === 403 ? 'You need permission to edit this business profile.' : 'I couldn’t confirm your profile was saved. No search started.')
        setStep('review'); return
      }
      saved = true
      window.dispatchEvent(new Event('profile-updated'))
      const res = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offer: sells, query: brief, icp: profile.buyer, reviewed: true }) })
      const j = await res.json().catch(() => null)
      if (res.ok && typeof j?.job_id === 'string' && /^[0-9a-f]{24}$/.test(j.job_id)) { go(`/app/leads?job_id=${j.job_id}`); return }
      if (!j || res.ok || (res.status >= 500 && !j.error)) return checkLeads()
      else {
        setRefused({ status: res.status, body: j })
      }
    } catch {
      if (saved) return checkLeads()
      setError('I couldn’t confirm your profile was saved. No search started.')
    } finally { active.current = false }
    setStep('review')
  }
  function skip() { try { sessionStorage.setItem(WELCOME_SKIPPED_KEY, '1') } catch { /* asked again next visit */ } go('/app/settings#account') }

  return (
    <div className="welcome mx-auto w-full [overflow-wrap:anywhere]" data-onboarding data-testid="welcome" data-step={step}>
      <div className="welcome-top">
        <span className="workspace-brand">dazl<span aria-hidden="true">✳</span></span>
        <span className="welcome-step">Step {step === 'site' || step === 'reading' ? '1' : '2'} of 2</span>
      </div>
      {step === 'site' && <form onSubmit={e => void infer(e)} id="welcome-form">
        {name && <p className="welcome-greeting">Hi {name}</p>}
        <h1>What do you <span>sell?</span></h1>
        <p className="welcome-sub">Share a website or a sentence about your business. You’ll review who to look for before the search starts.</p>
        <label htmlFor="welcome-site" className="block text-sm font-semibold mb-2">Website or short introduction</label>
        <textarea id="welcome-site" className="field w-full" rows={3} value={input} autoComplete="off" onChange={e => { setInput(e.target.value); setError(''); setManual(false) }} placeholder="yourcompany.com or a sentence about what you offer" />
      </form>}
      {working && <div role="status" data-testid="welcome-working">
        <h1>{step === 'starting' ? 'Starting your first search' : typed ? 'Finding your audience' : 'Reading your website'}</h1>
        <p className="welcome-sub">{step === 'reading' ? 'Next, review your suggested search.' : 'Opening your leads.'} {seconds >= 10 && <span>Still working…</span>}</p>
        <div className="welcome-progress" aria-hidden="true" />
      </div>}
      {step === 'review' && read && <section aria-labelledby="welcome-review">
        <h1 id="welcome-review">Your first <span>search</span></h1>
        <p className="welcome-sub"><span className="block text-sm font-semibold">What you sell</span>{read.sells}</p>
        <div className="welcome-preview">
          {editing ? <><label htmlFor="welcome-query" className="block font-semibold mb-2">First search</label>
            <textarea id="welcome-query" className="field w-full" rows={4} value={query} maxLength={600} autoFocus onChange={e => { setQuery(e.target.value); setError(''); setRefused(null)
              if (welcomeSearch(e.target.value) === welcomeQuery(read)) setKeep({ signals: false, exclude: false }) }} /></>
            : <p className="welcome-audience" data-testid="welcome-audience">{query}</p>}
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
            {read.summary && read.summary.trim() !== query.trim() && <p className="welcome-summary" data-testid="welcome-summary">{read.summary}</p>}
            {read.signals.length > 0 && <div className="welcome-criteria"><strong>Look for</strong><span>{read.signals.join(' · ')}</span></div>}
            {read.exclude.length > 0 && <div className="welcome-criteria"><strong>Exclude</strong><span>{read.exclude.join(' · ')}</span></div>}
          </>}
          <div className="welcome-links">
            <button type="button" onClick={() => setEditing(v => !v)}>{editing ? 'Done editing' : 'Edit search'}</button>
            <button type="button" onClick={() => { setError(''); setRefused(null); setStep('site') }}>Change introduction</button>
          </div>
        </div>
        {typed && <p className="text-sm text-[var(--ink-2)] mt-4">Starting this search saves your introduction in place of any previous website.</p>}
      </section>}
      {step === 'unconfirmed' && <h1>Check your leads</h1>}
      {message && <p role="alert" className="text-sm mt-4" data-testid="welcome-error">{message}</p>}
      {step === 'unconfirmed' && <Link prefetch={false} className="btn-ghost mt-4 inline-flex" href="/app/leads">Check Leads</Link>}
      {followLink && <Link prefetch={false} className="btn-ghost mt-4 inline-flex" href={followLink.href}>{followLink.label}</Link>}
      {showInterest && <PlanInterestBox show state={interest} reason={refused?.reason} onChange={setInterest} />}
      {refused?.notice === 'trial' && <div className="mt-4" data-testid="trial-refusal"><p className="text-sm mb-2">Your profile is saved. One more step before the first search:</p><TrialRefusalNotice reason={refused.reason} billing={billing} planInterest={interest} onPlanInterest={setInterest} /></div>}
      {!working && step !== 'unconfirmed' && !followLink && !showInterest && <div className="welcome-actions">
        {step === 'site' && !manual && <button type="button" className="mr-auto min-h-11 text-sm text-[var(--ink-2)] underline underline-offset-4" onClick={skip} data-testid="welcome-skip">Skip for now</button>}
        <button className="btn-primary" type={step === 'site' && !manual ? 'submit' : 'button'} form={step === 'site' && !manual ? 'welcome-form' : undefined} onClick={manual ? skip : step === 'review' ? finish : undefined} data-testid="welcome-next">{manual ? 'Set up manually' : step === 'site' ? 'Suggest customers' : 'Find my first leads'}</button>
      </div>}
    </div>
  )
}
