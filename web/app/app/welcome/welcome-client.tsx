'use client'
import { useEffect, useState } from 'react'
import { firstName, readFailure, searchStartsAfter, startingPicks, welcomeBuyer, welcomeCards, welcomeQuery, welcomeRead, WELCOME_SKIPPED_KEY, type CardId, type Picks, type WelcomeCard, type WelcomeRead } from '@/lib/welcome'
import { startRefusal, type StartRefusal } from '@/lib/scan/start-refusal'
import { planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import TrialRefusalNotice from '../trial-refusal-notice'

// First-run setup (owner decision 2026-12-12): the website, then one card at a time with the site's own answers ticked,
// then the first search. One field to type, one primary button on every step. Nothing is saved until the last card.
type Step = 'site' | 'reading' | 'company' | 'cards' | 'starting'
const PLAN = ['Read your website', 'Confirm your company', 'Confirm who buys from you', 'Find your first leads'] as const
const planAt = (step: Step): number => step === 'site' || step === 'reading' ? 0 : step === 'company' ? 1 : step === 'cards' ? 2 : 3

function go(to: string) { window.location.assign(to) }

export default function WelcomeClient() {
  const [name, setName] = useState('')
  const [step, setStep] = useState<Step>('site')
  const [site, setSite] = useState('')
  const [describe, setDescribe] = useState(false)   // no website: say what you sell instead
  const [sells, setSells] = useState('')
  const [editing, setEditing] = useState(false)
  const [read, setRead] = useState<WelcomeRead | null>(null)
  const [cards, setCards] = useState<WelcomeCard[]>([])
  const [at, setAt] = useState(0)
  const [picks, setPicks] = useState<Picks>({ who: [], where: [], industries: [], sizes: [], signals: [] })
  const [own, setOwn] = useState('')
  const [error, setError] = useState('')
  const [seconds, setSeconds] = useState(0)
  const [busy, setBusy] = useState(false)
  // the first search, once started ahead of the last card
  const [early, setEarly] = useState<Promise<{ job: string } | { refused: StartRefusal } | { failed: string }> | null>(null)
  const searching = early !== null
  // A first search the free allowance refuses (for one, an account that has not linked Google yet) shows the same notice,
  // with the same control, as the search field does. The answers are already saved by then.
  const [refused, setRefused] = useState<StartRefusal | null>(null)
  const [billing, setBilling] = useState(false)
  const [interest, setInterest] = useState<PlanInterestState | null>(null)
  useEffect(() => { void fetch('/api/usage').then(r => r.ok ? r.json() : null).then(j => { if (j) { setBilling(j.billing_available === true); setInterest(planInterestState(j)) } }).catch(() => {}) }, [])

  useEffect(() => { void fetch('/api/auth/email').then(r => r.ok ? r.json() : null).then(j => setName(firstName(j?.name))).catch(() => {}) }, [])
  useEffect(() => {
    if (step !== 'reading' && step !== 'starting') return
    const started = Date.now()
    const t = setInterval(() => setSeconds(Math.round((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(t)
  }, [step])

  function begin(next: WelcomeRead) {
    const made = welcomeCards(next)
    setRead(next); setSells(next.sells); setCards(made); setPicks(startingPicks(made)); setAt(0); setOwn(''); setStep('company')
  }
  async function readSite(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    setError('')
    if (describe) {
      const typed = sells.replace(/\s+/g, ' ').trim()
      if (typed.length < 3 || typed.length > 150) { setError('Describe what you sell in 3 to 150 characters.'); return }
      begin({ sells: typed, summary: '', who: [], industries: [], sizes: [], where: [], signals: [], exclude: [], source: '' }); return
    }
    const url = site.trim()
    if (url.length < 4 || !url.includes('.') || /\s/.test(url)) { setError('Type your website address, for example yourcompany.com.'); return }
    setBusy(true); setSeconds(0); setStep('reading')
    try {
      const r = await fetch('/api/scan/icp-from-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) })
      const j = await r.json().catch(() => null)
      const got = r.ok ? welcomeRead(j) : null
      if (got) begin(got)
      else { setError(r.ok ? 'dazl read the site but could not tell what you sell from it. Describe what you sell instead.' : readFailure(r.status, j)); setStep('site') }
    } catch { setError('Could not reach the server. Check your connection and try again.'); setStep('site') } finally { setBusy(false) }
  }
  const card = cards[at]
  const chosen = card ? picks[card.id] : []
  const toggle = (id: CardId, option: string) => setPicks(p => ({ ...p, [id]: p[id].includes(option) ? p[id].filter(x => x !== option) : [...p[id], option] }))
  function addOwn() {
    const typed = own.replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!card || typed.length < 2) return
    if (!card.options.includes(typed)) setCards(cs => cs.map(c => c.id === card.id ? { ...c, options: [...c.options, typed] } : c))
    if (!picks[card.id].includes(typed)) setPicks(p => ({ ...p, [card.id]: [...p[card.id], typed] }))
    setOwn('')
  }
  type Began = { job: string } | { refused: StartRefusal } | { failed: string }
  const saveAnswers = (r: WelcomeRead, p: Picks, query: string) => {
    const website = r.source || site.trim()
    return fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sells, ...(website ? { website } : {}), buyer: welcomeBuyer({ ...r, summary: r.summary || query }, p) }) })
  }
  // Saves the answers so far and starts the first search. It touches no screen state: the caller decides what to show.
  async function startSearch(r: WelcomeRead, p: Picks, query: string): Promise<Began> {
    try {
      const save = await saveAnswers(r, p, query)
      if (!save.ok) return { failed: save.status === 403 ? 'You need permission to edit this business profile.' : 'Could not save your answers. Try again.' }
      window.dispatchEvent(new Event('profile-updated'))
      const res = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offer: sells, query }) })
      const j = await res.json().catch(() => ({}))
      if (res.ok && typeof j.job_id === 'string' && /^[0-9a-f]{24}$/.test(j.job_id)) return { job: j.job_id }
      return { refused: startRefusal(res.status, j, billing) }
    } catch { return { failed: 'Could not reach the server. Check your connection and try again.' } }
  }
  async function finish() {
    const query = welcomeQuery(picks)
    if (busy || !read || !query) return
    setBusy(true); setError(''); setRefused(null); setSeconds(0); setStep('starting')
    try {
      // The search may already be running (it starts once the answers it is made of are confirmed): then only the last
      // answers are saved. One that did not start then is tried again now, and says why if it still cannot.
      let began = early ? await early : null
      if (began && 'job' in began) { await saveAnswers(read, picks, query).catch(() => null); window.dispatchEvent(new Event('profile-updated')) }
      else { setEarly(null); began = await startSearch(read, picks, query) }
      if ('job' in began) { go(`/app/leads?job_id=${began.job}`); return }
      if ('failed' in began) { setError(began.failed); setStep('cards'); return }
      // Your answers are saved; only the search did not start. Say why.
      setRefused(began.refused); setError(began.refused.notice === 'text' ? began.refused.text + ' Your answers are saved.' : ''); setStep('cards')
    } finally { setBusy(false) }
  }
  function next() {
    if (!card) return
    if (card.required && picks[card.id].length === 0) { setError('Add at least one.'); return }
    setError(''); setOwn('')
    if (at + 1 >= cards.length) { void finish(); return }
    // the answers the search is made of are in: start it now, and ask what is left while it runs
    const query = welcomeQuery(picks)
    if (read && query && !early && at === searchStartsAfter(cards)) setEarly(startSearch(read, picks, query))
    setAt(at + 1)
  }
  function skip() { try { sessionStorage.setItem(WELCOME_SKIPPED_KEY, '1') } catch { /* asked again next visit */ } go('/app/settings#account') }

  const working = step === 'reading' || step === 'starting'
  // one primary button, whatever the step
  const primary = step === 'site' ? { label: 'Start', onClick: undefined as (() => void) | undefined, submit: true }
    : step === 'company' ? { label: 'Looks right', onClick: () => { if (sells.trim().length < 3) { setError('Describe what you sell in 3 to 150 characters.'); return } setError(''); setEditing(false); setStep('cards') }, submit: false }
    : step === 'cards' && card ? { label: at + 1 < cards.length ? `Use selected · ${chosen.length}` : `Find my first leads · ${chosen.length}`, onClick: next, submit: false }
    : null
  return (
    <div className="welcome mx-auto w-full max-w-md px-4 py-10 sm:py-16" data-onboarding data-testid="welcome" data-step={step}>
      {/* Nothing takes focus on load: a keyboard user's first Tab reaches the skip link (#673). A field mounted later by a
          press (Describe instead, Edit) takes focus, because the person asked for it. */}
      {step === 'site' && <form onSubmit={e => void readSite(e)} id="welcome-form">
        <h1 className="text-3xl font-bold tracking-tight mb-2">{name ? `Hey ${name}.` : 'Welcome.'} Let&apos;s learn about your business</h1>
        <p className="text-sm text-[var(--ink-2)] mb-8">{describe ? 'One line is enough. You confirm everything before dazl searches.' : 'Give dazl your website. You confirm what it learns before it searches.'}</p>
        {describe
          ? <><label htmlFor="welcome-sells" className="block text-sm font-semibold mb-1.5">What you sell</label>
            <input id="welcome-sells" className="field w-full" value={sells} maxLength={150} onChange={e => setSells(e.target.value)} placeholder="Booking software for clinics" autoFocus /></>
          : <><label htmlFor="welcome-site" className="block text-sm font-semibold mb-1.5">Your website</label>
            <input id="welcome-site" className="field w-full" inputMode="url" autoComplete="url" value={site} onChange={e => setSite(e.target.value)} placeholder="example.com" /></>}
        <p className="text-sm mt-2"><button type="button" className="min-h-11 inline-flex items-center underline underline-offset-4 text-[var(--ink-2)]" data-testid="welcome-describe" onClick={() => { setDescribe(d => !d); setError('') }}>{describe ? 'Use my website instead' : 'No website yet? Describe what you sell.'}</button></p>
      </form>}

      {working && <div role="status" data-testid="welcome-working">
        <h1 className="text-2xl font-bold tracking-tight mb-6">{step === 'reading' ? `Reading ${site.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '')}` : 'Starting your first search'}</h1>
        <ol className="space-y-3" data-testid="welcome-plan">
          {PLAN.map((label, i) => {
            const now = planAt(step), state = i < now ? 'done' : i === now ? 'now' : 'todo'
            return <li key={label} className={`flex items-center gap-3 text-sm ${state === 'todo' ? 'text-[var(--ink-2)]' : ''}`}>
              <span aria-hidden className={`inline-block w-2 h-2 rounded-full shrink-0 ${state === 'now' ? 'bg-[var(--pink)] step-live' : state === 'done' ? 'bg-[var(--ink)]' : 'border border-[var(--line-2)]'}`} />
              <span className={state === 'now' ? 'font-semibold' : ''}>{label}</span>
              {state === 'now' && <span className="ml-auto tabular-nums text-[var(--ink-2)]">{seconds}s</span>}
            </li>
          })}
        </ol>
        <p className="text-sm text-[var(--ink-2)] mt-6">{step === 'reading' ? 'This takes about fifteen seconds.' : 'Leads appear on the next screen as dazl confirms them, each with its proof.'}</p>
      </div>}

      {step === 'company' && read && <section aria-labelledby="welcome-company">
        <h1 id="welcome-company" className="text-2xl font-bold tracking-tight mb-5">Confirm your company</h1>
        {editing
          ? <><label htmlFor="welcome-sells-edit" className="block text-sm font-semibold mb-1.5">What you sell</label>
            <textarea id="welcome-sells-edit" className="field w-full" rows={3} maxLength={150} value={sells} onChange={e => setSells(e.target.value)} autoFocus /></>
          : <p className="text-base font-semibold mb-3" data-testid="welcome-sells-line">{sells}</p>}
        {read.summary && <p className="text-[15px] leading-relaxed text-[var(--ink-2)] mt-3" data-testid="welcome-summary">{read.summary}</p>}
      </section>}

      {step === 'cards' && card && <section aria-labelledby="welcome-card" data-testid={`welcome-card-${card.id}`}>
        <div className="flex items-start justify-between gap-4 mb-1">
          <h1 id="welcome-card" className="text-2xl font-bold tracking-tight">{card.title}</h1>
          <span className="flex gap-1.5 mt-3 shrink-0" aria-label={`Question ${at + 1} of ${cards.length}`}>{cards.map((c, i) => <span key={c.id} aria-hidden className={`w-2 h-2 rounded-full ${i === at ? 'bg-[var(--ink)]' : 'border border-[var(--line-2)]'}`} />)}</span>
        </div>
        {card.note && <p className="text-sm text-[var(--ink-2)] mb-4">{card.note}</p>}
        {searching && at > searchStartsAfter(cards) && <p className="text-sm text-[var(--ink-2)] mb-4" data-testid="welcome-searching">dazl is already searching while you answer this.</p>}
        <ul className="mt-4 space-y-2">
          {card.options.map(option => {
            const on = chosen.includes(option)
            return <li key={option}><label className={`welcome-option flex items-center gap-3 px-4 py-3 text-[15px] cursor-pointer border rounded-[var(--radius-dazl-card)] ${on ? 'border-[var(--ink)] bg-[var(--soft)]' : 'border-[var(--line)]'}`}>
              <input type="checkbox" className="w-4 h-4 accent-[var(--pink)]" checked={on} onChange={() => toggle(card.id, option)} />{option}
            </label></li>
          })}
          {card.placeholder && <li className="flex gap-2">
            <input className="field flex-1 min-w-0" aria-label="Write your own" value={own} maxLength={120} onChange={e => setOwn(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addOwn() } }} placeholder={card.options.length ? 'Write your own' : card.placeholder} data-testid="welcome-own" />
            <button type="button" className="btn-ghost" disabled={own.trim().length < 2} onClick={addOwn}>Add</button>
          </li>}
        </ul>
      </section>}

      {error && <p role="alert" className="text-sm mt-4" data-testid="welcome-error">{error}</p>}
      {refused?.notice === 'trial' && step === 'cards' && <div className="mt-4" data-testid="trial-refusal"><p className="text-sm mb-2">Your answers are saved. One more step before the first search:</p><TrialRefusalNotice reason={refused.reason} billing={billing} planInterest={interest} onPlanInterest={setInterest} /></div>}
      {primary && <div className="mt-8 flex items-center justify-end gap-5">
        {step === 'site' && <button type="button" className="mr-auto min-h-11 inline-flex items-center text-sm text-[var(--ink-2)] underline underline-offset-4" onClick={skip} data-testid="welcome-skip">Skip for now</button>}
        {step === 'company' && <button type="button" className="min-h-11 inline-flex items-center text-sm text-[var(--ink-2)]" onClick={() => setEditing(v => !v)}>{editing ? 'Done editing' : 'Edit'}</button>}
        {step === 'cards' && !(searching && at === searchStartsAfter(cards) + 1) && <button type="button" className="min-h-11 inline-flex items-center text-sm text-[var(--ink-2)]" onClick={() => { setError(''); setOwn(''); if (at > 0) setAt(at - 1); else setStep('company') }}>Back</button>}
        <button className="btn-primary" type={primary.submit ? 'submit' : 'button'} form={primary.submit ? 'welcome-form' : undefined} onClick={primary.onClick} data-testid="welcome-next">{primary.label}</button>
      </div>}
    </div>
  )
}
