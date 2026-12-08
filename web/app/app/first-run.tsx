'use client'
import { OptionalRegistryNote } from './optional-registry-note'
import { useEffect, useMemo, useRef, useState } from 'react'
import TrialRefusalNotice, { savePendingSearch, takeGoogleLinkResult, takePendingSearch } from './trial-refusal-notice'
import PlanInterestBox from './plan-interest-box'
import { offersPlanInterest, planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import { useRouter } from 'next/navigation'
import { doneNotice, type DoneNotice } from '@/lib/scan/done-notice'
import { ScanDoneNotice } from './leads/scan-done-notice'
import KeyInline from './key-inline'
import { normalizeWebsite, suggestPlays, type Brain } from '@/lib/onboarding'
import { knownErrorCopy } from '@/lib/error-copy'
import InfoTip from './ui/info-tip'
import { Icon } from './ui/icons'
import { Avatar, Pill, Stepper } from './ui/bits'
import BrainGraph from './onboarding/brain-graph'
import FirstReview from './onboarding/first-review'
import { brainFacts, type BrainFact } from '@/lib/brain'
import { siteReadReason } from '@/lib/scan/site-read-copy'
import { NO_KEY_SCAN_REFUSED, quotaUsedUp, trialCountText, trialExhaustedCopy, trialSummary, type TrialBlock } from '@/lib/trial-copy'
import { previewSplit, type PreviewLead } from '@/lib/journey'
import ResearchReview, { asResearchBlock } from './research-review'
import { approveState, leadCardSummary } from '@/lib/scan/lead-card'
import { identityOf } from '@/lib/scan/opportunity'
import { leadPerson, personBasis, NO_BUYER } from '@/lib/people/lead-person'
import { calendarDay } from '@/lib/day'
import { sourceName, stateText } from '@/lib/source-progress-copy'
import type { First5View } from '@/lib/scan/first5'
import type { SourceProgress } from '@/lib/scan/progress'
import { icpLoss, normalizeIcp } from '@/lib/scan/icp'
import ManualNativeTargetReview from './manual-native-target-review'
import { trackClient } from '@/lib/analytics/track-client'
import { acceptedTarget, buildManualNativeTarget, targetFields, type AcceptedTarget, type TargetFields } from './manual-native-target'
import { clearKeptOffer, fitSells, keptOfferStorage, readKeptOffer } from '@/lib/kept-offer'

const CLAUDE_SEARCH_POLICY = 'anthropic_estimated_v1'


type Step = 'site' | 'building' | 'ready' | 'review' | 'brain' | 'ask'
interface Usage { has_key: boolean; trial: TrialBlock | null; billing_available?: boolean; plan_interest?: boolean; plan_interest_email?: string }

// Lists are separated by semicolons, as in Home's profile editor (lib/journey.ts), so an item that contains a comma
// ("London, UK", "Head of Sales, EMEA") stays one item from the read to the scan.
const list = (s: string) => s.split(';').map(x => x.trim()).filter(Boolean)
const REVEAL_MS = 180
// The ready screen's first play is the fast first scan (free sources, seconds rather than minutes): its read-only status
// is polled more often so the live view and the first lead cards keep up with it.
const POLL_MS = 1500
const FIRST = 5
// The "What you sell" field's limit; what the person wrote on the home page is shortened to it.
const SELLS_MAX = 150
const KEPT_NOTE = 'We kept what you wrote on the home page. Change it if you like.'
const SITE_ERR: Record<string, string> = {
  invalid: 'That address is not a public website.', not_public: 'That address is not a public website.',
  js_only: 'We could not read enough text from that page (it may need JavaScript). Try your about page, or fill in the profile yourself.',
  not_html: 'We could not read enough text from that page. Try your about page, or fill in the profile yourself.',
  blocked: 'That site did not let us read it. Fill in the profile yourself instead.', timeout: 'That site took too long to answer. Try again, or fill in the profile yourself.',
}

// First run on Home: website -> editable "what you sell and who buys it" -> one sentence (3 suggested plays) -> Run.
// Shown to a new account (no business details, no searches); after that Home shows the journey (the children).
export default function FirstRun({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const [ready, setReady] = useState<'loading' | 'wizard' | 'home'>('loading')
  const [usage, setUsage] = useState<Usage | null>(null)
  const [step, setStep] = useState<Step>('site')
  const [claudeSearch, setClaudeSearch] = useState(false)
  const [targetReview, setTargetReview] = useState<{query:string;stay:boolean;initial:TargetFields;retained:string[];makeBody:(query:string,draft:TargetFields)=>string|null} | null>(null)
  const activeTargetReview = useRef<typeof targetReview>(null)
  const [website, setWebsite] = useState('')
  const [bizName, setBizName] = useState('')
  const [sells, setSells] = useState('')
  const [summary, setSummary] = useState('')
  const [who, setWho] = useState('')
  const [industries, setIndustries] = useState('')
  const [where, setWhere] = useState('')
  const [signals, setSignals] = useState('')
  const [sizes, setSizes] = useState('')
  const [exclude, setExclude] = useState('')
  const [readFrom, setReadFrom] = useState('')
  // #1571: the person chose "No website" and nothing was read, so the fields start empty. Only then: an account that comes back
  // with a saved profile gets its saved answers in the fields, and the screen must not call them empty.
  const [manual, setManual] = useState(false)
  // What was put in the website and "What you sell" fields from the home page (lib/kept-offer.ts). The line beside a
  // field shows while the field still holds exactly that.
  const [keptFill, setKeptFill] = useState({ website: '', sells: '' })
  const [ask, setAsk] = useState('')
  // True while the sentence is a suggestion (picked or prefilled), false once the user types their own. A suggestion is
  // replaced when the profile changes, so the box never keeps a sentence built from an older profile.
  const [askIsSuggestion, setAskIsSuggestion] = useState(true)
  const [busy, setBusy] = useState(false)
  // The source-backed research block from the website read (#379): carried untouched through the reviewed profile
  // into the scan, so the play keeps its provenance and per-offer corrections.
  const [research, setResearch] = useState<unknown>(null)
  // The saved profile's fixed fields that have no editor box here (country, language, window_days, lookalike):
  // kept verbatim through a reopen/edit/save, never silently dropped by the flat form.
  const [buyerRest, setBuyerRest] = useState<Record<string, unknown>>({})
  const [error, setError] = useState('')
  const [needKey, setNeedKey] = useState(false)
  // GetFoolish/dazl-qa#2: the reason the server gave with the refusal now shown in the error line, stored with a
  // "Tell me when plans open" sign-up made under it
  const [refusedReason, setRefusedReason] = useState<unknown>(null)
  // #1095: a free-trial refusal (its reason) and the search it refused, shown as words with the way forward; the result
  // of a Google link this page started (?google=...).
  const [trialRefused, setTrialRefused] = useState<{ reason: unknown; query: string } | null>(null)
  const [linkNote, setLinkNote] = useState<{ ok: boolean; text: string } | null>(null)
  // The free website read (#409): only facts the page itself states, each with its source URL. Set when the account
  // has no AI key; the profile form below stays the user's to fill - nothing here is inferred.
  const [freeRead, setFreeRead] = useState<{ site: string; source: string; facts: { kind: string; text: string; source: string }[]; trial?: string } | null>(null)
  // The brain: facts from the website read, revealed one by one while it builds.
  const [facts, setFacts] = useState<BrainFact[]>([])
  const [shown, setShown] = useState(0)
  // The first play started from the ready screen, watched in place: its status and, once done, its ready leads.
  // f5: the fast first scan's view (lib/scan/first5.ts, served by the status route for a mode=first5 job): live
  // per-source progress, candidates so far and the verified leads. null for a job without it (then the leads read is used).
  const [first, setFirst] = useState<{ id: string; status: string; leads: PreviewLead[] | null; f5: First5View | null; marketNotice?: string; note?: DoneNotice | null; query: string; claudeSearch: boolean; reviewedTarget?:AcceptedTarget } | null>(null)

  // Fills the step-2 buyer fields from a profile (the saved one on load, or a fresh website read). The saved profile's
  // research block comes back too: reopening the editor (?setup=brain) must keep every Add/Dismiss, hold and answer it
  // carries, or the next save would silently drop them. Loading is never an approval - only the person's own
  // Add/Dismiss clicks change decisions.
  const fillBuyer = (b: Partial<Brain> & { sizes?: string[]; exclude?: string[]; research?: unknown }) => {
    const j = (v?: string[]) => (v ?? []).join('; ')
    setSummary(b.summary ?? ''); setWho(j(b.who)); setIndustries(j(b.industries)); setWhere(j(b.where)); setSignals(j(b.signals)); setSizes(j(b.sizes)); setExclude(j(b.exclude))
    // null when the loaded profile carries none: a stale block from an earlier read must not survive into the next save.
    setResearch(asResearchBlock(b.research))
    const rest = { ...(b as Record<string, unknown>) }
    for (const k of ['summary', 'who', 'industries', 'sizes', 'where', 'signals', 'exclude', 'research']) delete rest[k]
    setBuyerRest(rest)
  }
  // #1325 F1: the Google-return note is for one return, as on Leads: history movement (back/forward) drops it.
  useEffect(() => {
    const drop = () => { setLinkNote(null); activeTargetReview.current = null; setTargetReview(null) }
    window.addEventListener('popstate', drop)
    return () => window.removeEventListener('popstate', drop)
  }, [])
  const loadUsage = () => fetch('/api/usage').then(r => r.ok ? r.json() : null).then(j => { if (j) setUsage(j) }).catch(() => {})
  useEffect(() => {
    void Promise.all([
      fetch('/api/scan/jobs').then(r => r.ok ? r.json() : null).catch(() => null),
      fetch('/api/settings/profile').then(r => r.ok ? r.json() : null).catch(() => null),
      loadUsage(),
    ]).then(async ([jobs, profile]) => {
      if (profile && jobs?.jobs?.length === 0) {
        await fetch('/api/settings/search-market', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ locale: navigator.language }),
          signal: AbortSignal.timeout(2_000),
        }).catch(() => null)
      }
      if (profile) {
        setWebsite(String(profile.website ?? '')); setSells(String(profile.sells ?? '')); setBizName(String(profile.business_name ?? ''))
        if (profile.buyer) fillBuyer(profile.buyer)
      }
      // A new account that wrote its offer on the home page before signing up does not type it again. Only when the
      // saved profile has neither field, and never over something already in a field. It stays in the browser until
      // a profile save succeeds (readSite, saveBrain).
      const kept = profile && !profile.website && !profile.sells ? readKeptOffer(keptOfferStorage(), Date.now()) : null
      if (kept) {
        const fill = { website: kept.website, sells: fitSells(kept.offer, SELLS_MAX) }
        setWebsite(prev => prev.trim() ? prev : fill.website)
        setSells(prev => prev.trim() ? prev : fill.sells)
        setKeptFill(fill)
      }
      // ?setup=brain (the Home checklist's "Build" link) reopens these steps at the buyer profile for any account;
      // ?setup=site starts them at the website.
      // #1095: back from linking Google: say how it went and reopen the same search, ready to run
      const linked = takeGoogleLinkResult()
      // EVERY result (success or failure) reopens the steps where the search was started (default: ready), with the
      // note and the search; Home has no place for either, and ?google= is already gone from the address bar.
      if (linked) {
        setLinkNote(linked)
        const pending = takePendingSearch()
        if (pending && !linked.ok) savePendingSearch(pending.query, pending.step ?? undefined, pending.at) // kept for the next attempt, same expiry
        if (pending) { setAsk(pending.query); setAskIsSuggestion(false) }
        // a failed link: the refusal is back with its way forward (Link Google again, or the password first)
        if (!linked.ok) setTrialRefused({ reason: 'google_required', query: pending?.query ?? '' })
        const at = pending?.step
        // ready shows what dazl knows about the business: only when it knows something, otherwise start at the website
        const knowsBusiness = !!(profile && (profile.website || profile.sells || profile.buyer))
        setStep(at === 'ask' || at === 'site' ? at : knowsBusiness ? 'ready' : 'site'); setReady('wizard'); return
      }
      const setup = new URLSearchParams(window.location.search).get('setup')
      if (setup === 'brain') { setStep(profile?.website || profile?.sells ? 'brain' : 'site'); setReady('wizard'); return }
      if (setup === 'site') { setReady('wizard'); return }
      // A new account (nothing known about the business, no searches) gets the steps; every other account gets the
      // journey, which asks for the business itself when it is missing. Anything unreadable falls back to the normal
      // Home rather than trapping a returning user in the wizard.
      const known = !!(profile && (profile.website || profile.sells || profile.buyer))
      setReady(profile && !known && jobs && Array.isArray(jobs.jobs) && jobs.jobs.length === 0 ? 'wizard' : 'home')
    })
  }, [])

  const brain: Brain = { summary: summary || sells, who: list(who), industries: list(industries), where: list(where), signals: list(signals) }
  const plays = useMemo(() => suggestPlays(brain), [summary, sells, who, industries, where, signals]) // eslint-disable-line react-hooks/exhaustive-deps
  // The reviewed profile exactly as shown in step 2; it goes to the search with the sentence (no hidden fields).
  const profile = { ...buyerRest, summary: (summary || sells).trim(), who: list(who), industries: list(industries), sizes: list(sizes), where: list(where), signals: list(signals), exclude: list(exclude), ...(research ? { research } : {}) }

  // Watch the first play: its status every few seconds until it settles, then its ready leads (the same gates as Home).
  const firstId = first?.id ?? null, firstStatus = first?.status ?? null
  useEffect(() => { if (firstId && first?.leads) trackClient('leads_shown', { count: first.leads.length, job_id: firstId }) }, [firstId, first?.leads])
  useEffect(() => {
    if (!firstId || !firstStatus) return
    if (firstStatus === 'done') {
      void fetch(`/api/leads?job_id=${firstId}`).then(r => r.ok ? r.json() : null).catch(() => null).then(j => setFirst(f => f && f.id === firstId ? { ...f, leads: Array.isArray(j?.leads) ? j.leads : [] } : f))
      return
    }
    if (firstStatus === 'failed') return
    let active = true
    let issued = 0
    let applied = 0
    const poll = async () => {
      const sequence = ++issued
      const j = await fetch(`/api/scan/status?job_id=${firstId}`).then(r => r.ok ? r.json() : null).catch(() => null)
      if (!active || sequence <= applied || !j?.status) return
      applied = sequence
      const report = j.run_report?.at(-1)
      const marketNotice = report?.attempt === j.attempts ? report?.market_notice : null
      // note: what a finished scan says about itself (a free scan's spending stop, or a result that is partial and why), from this same status read
      setFirst(f => f && f.id === firstId ? { ...f, status: j.status, marketNotice, note: doneNotice(j), f5: j.first5 && typeof j.first5 === 'object' ? j.first5 : f.f5 } : f)
    }
    // The first read right away (the live view should not sit empty for a whole interval), then every few seconds.
    const t0 = setTimeout(poll, 400)
    const t = setInterval(poll, POLL_MS)
    return () => { active = false; clearTimeout(t0); clearInterval(t) }
  }, [firstId, firstStatus])

  if (ready === 'loading') return null
  if (ready === 'home') return <>{children}</>

  const hasKey = !!usage?.has_key
  // GetFoolish/dazl-qa#2: whether a plan can be bought (GET /api/usage); false until known
  const billing = usage?.billing_available === true
  // GetFoolish/dazl-qa#2 (owner decision 2026-12-08): whether this account already asked to be told when plans open, and the
  // address the box names, from the same usage read; a press marks it here so every box on the page confirms
  const planInterest = planInterestState(usage)
  const changedPlanInterest = (next: PlanInterestState) => setUsage(u => u ? { ...u, plan_interest: next.registered, plan_interest_email: next.email } : u)
  const trialLeft = !hasKey && usage?.trial?.funded ? usage.trial.remaining : 0
  // Keyless with no trial searches: no path on the ready step may promise or start a search this account cannot run.
  const noPool = !hasKey && usage !== null && trialLeft === 0
  // Until usage answers (loading) or if it failed, the pool is unknown: no start path may fire either.
  const poolUnknown = usage === null

  // Website only: dazl reads it, shows each inferred fact landing on the brain, saves the profile it inferred (the user
  // can edit it any time; nothing is asked up front) and opens the ready screen.
  async function readSite(e?: React.FormEvent) {
    e?.preventDefault(); setError('')
    const url = normalizeWebsite(website)
    if (!url) return setError('Enter your website, like acme.com.')
    setBusy(true); setFacts([]); setShown(0); setStep('building')
    // Every new read drops the last read's AI hypotheses: they are transient (never part of the saved profile), and a
    // free read, a failed read or a read of a DIFFERENT site must never show them beside its own result. Saved profile
    // fields are untouched - they carry the person's own edits, and the keyed read saved them with that provenance.
    setResearch(null)
    try {
      const r = await fetch('/api/scan/icp-from-url', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) {
        setStep('site')
        if (j.error === 'no_api_key') return setError(siteReadReason(null))
        return setError(knownErrorCopy(j.error) ?? SITE_ERR[j.error] ?? (r.status === 429 ? 'Too many website reads. Try again later, or fill in the profile yourself.' : 'Could not read that site. Fill in the profile yourself instead.'))
      }
      if (j.free === true) {
        // Keyless free read: show the page's own facts, route to the reviewable manual profile. No brain facts, no
        // inferred draft, no auto-save - and no promise of a free search (the ask step prices key/trial honestly).
        setFreeRead({ site: String(j.site ?? ''), source: String(j.source ?? ''), facts: Array.isArray(j.facts) ? j.facts : [], ...(typeof j.trial === 'string' ? { trial: j.trial } : {}) })
        // Research from any earlier keyed read was already cleared when this read began; the profile fields keep
        // their values (keyed reads save them; the person's edits are their own), and nothing here re-infers them.
        try { setReadFrom(new URL(String(j.source ?? '')).hostname) } catch { setReadFrom('your website') }
        setWebsite(url)
        setStep('brain')
        return
      }
      setFreeRead(null)
      if (j.sells) setSells(String(j.sells))
      fillBuyer(j.icp ?? {})
      const rb = asResearchBlock((j.icp as { research?: unknown })?.research)
      setResearch(rb)
      // A 'Who buys this?' answer carried across a recrawl is the person's own words: it belongs in the visible field.
      const ansT = rb?.ans?.t?.trim()
      if (ansT) setWho(prev => prev.split(';').map(x => x.trim().toLowerCase()).includes(ansT.toLowerCase()) ? prev : prev.trim() ? `${prev}; ${ansT}` : ansT)
      try { setReadFrom(new URL(j.source).hostname) } catch { setReadFrom('your website') }
      setWebsite(url)
      const f = brainFacts({ ...j, business_name: bizName })
      setFacts(f)
      for (let i = 1; i <= f.length; i++) { setShown(i); await new Promise(res => setTimeout(res, REVEAL_MS)) }
      // Saved exactly as read (the same POST the profile form uses); edited later from Home or "Edit what dazl inferred".
      const b = j.icp ?? {}
      const arr = (v: unknown) => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
      // The research block rides along from the first save too, so a reload before the person's first edit still has
      // the provenance and any decisions it already carries (a recrawl's own read replaces it below, never drops it).
      const rest = { ...((b ?? {}) as Record<string, unknown>) }
      for (const k of ['summary', 'who', 'industries', 'sizes', 'where', 'signals', 'exclude', 'research']) delete rest[k]
      const buyer = { ...rest, summary: String(b.summary ?? j.sells ?? '').trim(), who: arr(b.who), industries: arr(b.industries), sizes: arr(b.sizes), where: arr(b.where), signals: arr(b.signals), exclude: arr(b.exclude), ...((b as { research?: unknown }).research ? { research: (b as { research?: unknown }).research } : {}) }
      const sr = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sells: String(j.sells ?? ''), website: url, business_name: bizName, buyer }) }).catch(() => null)
      if (!sr?.ok) { const sj = await sr?.json().catch(() => ({})); setError(sj?.error || 'Could not save what dazl inferred. Check it and save it yourself.'); setStep('brain'); return }
      clearKeptOffer(keptOfferStorage())
      window.dispatchEvent(new Event('profile-updated'))
      setStep('ready')
    } catch { setStep('site'); setError('Could not reach the server. Check your connection and try again.') } finally { setBusy(false) }
  }

  async function saveBrain(e: React.FormEvent) {
    e.preventDefault(); setError(''); setBusy(true)
    try {
      const r = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sells, website: normalizeWebsite(website), business_name: bizName, buyer: profile }) })
      const j = await r.json().catch(() => ({}))
      if (!r.ok) return setError(j.error || 'Could not save')
      clearKeptOffer(keptOfferStorage())
      window.dispatchEvent(new Event('profile-updated')) // the Home checklist re-reads the saved profile
      // The box starts empty under its three suggestions; a sentence the user typed is kept, a picked suggestion is not.
      if (askIsSuggestion || !ask.trim()) { setAsk(''); setAskIsSuggestion(true) }
      setStep('ask')
    } catch { setError('Could not reach the server. Try again.') } finally { setBusy(false) }
  }

  // Consent is per play, not inherited from the saved Claude-only setup.
  const claudeSearchOption = (
    <label className="mt-3 flex items-start gap-2 text-sm text-[var(--ink-2)]">
      <input type="checkbox" className="mt-1" checked={claudeSearch} disabled={busy}
        onChange={e => { setClaudeSearch(e.target.checked); setError('') }} data-testid="claude-search-opt-in" />
      <span><strong>Use Claude Web Search for this play</strong><br />
        This option is outside the free trial. No paid third-party APIs.
        Target cost is under US$5. Actual provider costs can exceed that estimate.
      </span>
    </label>
  )

  // One scan from one sentence: the box, or a suggested play picked with one click (it goes in the box and starts at once).
  async function run(e: React.FormEvent) { e.preventDefault(); await reviewOrStart(ask) }
  async function reviewOrStart(sentence: string, stay = false) {
    if (!claudeSearch || askIsSuggestion) return start(sentence,stay)
    if (busy || activeTargetReview.current || sentence.trim().length < 3) return
    // Independent of saved settings: freeze the as-shown profile; the review can revise the exact typed query.
    const snapshot = structuredClone(profile)
    const windowDays = (snapshot as {window_days?:unknown}).window_days
    const retained = [
      ...(snapshot.sizes.length ? [`Company sizes: ${snapshot.sizes.join('; ')}`] : []),
      ...(typeof windowDays==='number' ? [`Time window: ${windowDays} days`] : []),
      ...(snapshot.exclude.length ? [`Exclude: ${snapshot.exclude.join('; ')}`] : []),
    ]
    const review = {query:sentence.trim(),stay,initial:targetFields(snapshot),retained,makeBody:(revisedQuery:string,draft:TargetFields)=>{
      const body = buildManualNativeTarget(revisedQuery,snapshot,draft)
      if (!body) return null
      const icp = JSON.parse(body).icp
      return icpLoss(icp).length || !normalizeIcp(icp) ? null : body
    }}
    setError('')
    activeTargetReview.current = review
    setTargetReview(review)
  }
  async function start(sentence: string, stay = false, reviewedBody?:string) {
    if (busy || sentence.trim().length < 3) return
    const useClaudeSearch = !!reviewedBody || claudeSearch
    setClaudeSearch(false)
    setError(''); setTrialRefused(null); setLinkNote(null); setBusy(true)
    try {
      // Older servers reject all first5 budgets. Use that boundary to refuse rather than accidentally start
      // an ordinary scan on a server that does not understand the opt-in.
      const r = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: reviewedBody ?? JSON.stringify({
        query: sentence.trim(), icp: profile, research_decisions: asResearchBlock(research)?.decisions,
        // Ready's quick play and an explicit Web Search opt-in use first5. Unselected Ask/Play keeps the full scan.
        ...(stay || useClaudeSearch ? { mode: 'first5' } : {}),
        ...(useClaudeSearch ? { budget: { web_search: CLAUDE_SEARCH_POLICY } } : {}),
      }) })
      const j = await r.json().catch(() => ({}))
      const effectiveTarget = reviewedBody && r.status===202 ? acceptedTarget(j.accepted_target,sentence.trim()) : null
      if (reviewedBody && r.ok && j.web_search_policy === CLAUDE_SEARCH_POLICY && (!effectiveTarget || !/^[a-f0-9]{24}$/.test(j.job_id ?? ''))) {
        return setError('Could not verify the accepted target. Check your scan history before trying again.')
      }
      if (reviewedBody && j.error==='target_review_conflict') {
        return setError('Part of this target conflicts with criteria you previously rejected. Change the target and review it again. Nothing started.')
      }
      if (reviewedBody && j.error==='invalid_target_review') {
        return setError('Could not verify the target review. Review the search again. Nothing started.')
      }
      const claudePolicyConfirmed = j.web_search_policy === CLAUDE_SEARCH_POLICY
        && ((j.provider_policy === 'claude_only_v1' && j.execution === 'local_once_v1')
          || (j.discovery_source === 'company_first_v1' && j.execution === 'queued'))
      if (useClaudeSearch && r.ok && (!j.job_id || !claudePolicyConfirmed)) {
        return setError('The server did not confirm the Claude Web Search policy. Check your scan history before trying again.')
      }
      if (useClaudeSearch && j.error === 'qa_search_requires_own_key') {
        return setError('Claude Web Search is unavailable for this workspace and cannot use the free trial. Nothing started.')
      }
      if (r.ok && j.job_id) {
        // From the ready screen the first play is watched in place; from the play step it opens its live progress.
        if (stay || useClaudeSearch) { if (useClaudeSearch) setStep('ready'); setFirst({ id: j.job_id, status: 'pending', leads: null, f5: null, query: sentence.trim(), claudeSearch: useClaudeSearch, ...(effectiveTarget ? {reviewedTarget:effectiveTarget} : {}) }); return }
        router.push(`/app/leads?job_id=${encodeURIComponent(j.job_id)}`); return
      }
      if (useClaudeSearch && (j.error === 'invalid_budget' || j.error === 'unknown_mode')) return setError('This server does not support Claude Web Search for first play yet. Nothing started.')
      if (useClaudeSearch && (j.error === 'qa_isolation_unavailable' || j.error === 'qa_local_busy')) return setError(j.message || 'The Claude Web Search worker could not start. Nothing started.')
      // #1095: never the raw code; the reason in words and the way forward (Link Google for a password account)
      if (j.error === 'trial_unavailable') { setTrialRefused({ reason: j.reason ?? null, query: sentence.trim() }); return }
      if (j.error === 'no_api_key' || j.error === 'trial_exhausted') { setNeedKey(true); setRefusedReason(j.reason ?? null); return setError(j.error === 'trial_exhausted' ? trialExhaustedCopy(j.reason, billing) : NO_KEY_SCAN_REFUSED) }
      setError(knownErrorCopy(j.error) ?? (j.error === 'quota_exceeded' ? quotaUsedUp(billing) : j.error || 'Could not start the search.'))
    } catch { setError('Could not reach the server. Check your connection and try again.') } finally { setBusy(false) }
  }

  if (targetReview) {
    const discard = () => { activeTargetReview.current = null; setTargetReview(null) }
    return <main className="fixed inset-0 z-50 overflow-y-auto bg-[var(--canvas)] p-5 app-ui">
      <ManualNativeTargetReview {...targetReview} onCancel={discard} onConfirm={body=>{
        if (activeTargetReview.current !== targetReview) return
        discard()
        const {query}: {query:string}=JSON.parse(body)
        void start(query,targetReview.stay,body)
      }} />
    </main>
  }

  // Website, building and ready are one full-screen flow (no menu, the brain behind it); editing the profile and the
  // play step stay as regular pages for anyone who wants them.
  if (step === 'site' || step === 'building' || step === 'ready' || step === 'review') {
    const split = first?.leads ? previewSplit(first.leads as PreviewLead[]) : null
    const readyLeads = split?.opportunities ?? []
    // Ready to contact = what the approve gate accepts now (evidence, a published email, a confirmed company website,
    // known timing: lib/scan/lead-card.ts approveState), on the full lead rows. Anything short of that needs research and
    // is never offered for outreach. null until the rows are read.
    const ready = first?.leads ? readyLeads.filter(l => approveState(l).ok) : null
    const readyIds = new Set((ready ?? []).map(l => l.id))
    const gapOf = (id: string) => { const row = readyLeads.find(l => l.id === id) ?? (first?.leads as PreviewLead[] | null)?.find(l => l.id === id); if (!row) return 'Not checked against the ready bar yet.'; const st = approveState(row)
      // This card has no Details panel (the CTA below opens the leads, where it is), so that pointer is dropped here.
      return st.ok ? null : st.reason.replace(/\s*See Details[^.]*\./, '')
    }
    const active = first && first.status !== 'done' && first.status !== 'failed'
    // The fast first scan's own view, when the status read serves one: it decides what is shown while and after it runs.
    const f5 = first?.f5 ?? null
    const f5Live = !!f5 && f5.state === 'finding' && first?.status !== 'failed'
    const f5Ready = f5 && !f5Live && ready ? ready.length : 0
    const f5Found = f5?.leads.length ?? 0
    // The cards shown that still need research. A ready lead can sit outside the five shown (the full rows hold every lead), so this is counted on the cards, not as found minus ready.
    const f5NeedResearch = f5 && ready ? f5.leads.filter(l => !readyIds.has(l.id)).length : 0
    // The one sentence: what the user typed, else the top suggestion from the profile (so nothing has to be typed).
    const sentence = askIsSuggestion ? (ask || plays[0] || '') : ask
    const candidatesSoFar = f5 ? f5.sources.reduce<number | null>((n, x) => x.candidates == null ? n : (n ?? 0) + x.candidates, null) : null
    const readingNow = f5?.sources.filter(x => x.state === 'running').map(x => sourceName(x.source)) ?? []
    const day = calendarDay // the same calendar day in every time zone
    const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return u } }
    // #1037: who to contact on each lead, from the stored people rows (never invented; null = "No buyer named yet").
    const buyerRoles = (first?.reviewedTarget?.who ?? profile.who).join('; ')
    const buyerOf = (l: PreviewLead) => leadPerson(l.enrichments, buyerRoles, undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))
    const fullRow = (id: string) => (first?.leads as PreviewLead[] | null)?.find(x => x.id === id) ?? null
    const person = (l: PreviewLead) => {
      const c = leadCardSummary(l)
      // #1037: the person comes ONLY from lib/people/lead-person.ts (the same rule as the Leads row): nobody it accepts
      // means the row names nobody, never a person parsed back out of the contact line.
      const lp = buyerOf(l)
      return lp ? { name: lp.name, line: [lp.title, c.company].join(' · '), company: c.company } : { name: c.company, line: `${NO_BUYER} · ${c.sourceHost}`, company: c.company }
    }
    return (
      <div className="fixed inset-0 z-50 overflow-y-auto bg-[var(--canvas)] app-ui" data-testid="onboarding-screen" data-step={step}>
        {step !== 'site' && <BrainGraph facts={facts} shown={step === 'ready' || step === 'review' ? facts.length : shown} faint={step === 'ready' || step === 'review'} reading={step === 'building'} />}
        <ul className="sr-only" aria-label="What dazl inferred">{facts.slice(0, step === 'ready' ? facts.length : shown).map(f => <li key={f.kind + f.text}>{f.label}: {f.text}</li>)}</ul>
        <div className="relative min-h-full flex flex-col">
          <div className="px-5 sm:px-10 py-5 flex items-center justify-between">
            <span className="text-xl font-bold tracking-tight">dazl<span className="text-[var(--pink)]">.</span></span>
            {step === 'review' && <button type="button" className="text-sm text-[var(--ink-2)] hover:text-[var(--ink)]" onClick={() => setStep('ready')} data-testid="review-back">Back to your leads</button>}
            {step === 'ready' && <button type="button" className="text-sm text-[var(--ink-2)] hover:text-[var(--ink)]" onClick={() => setReady('home')}>Skip to Home</button>}
          </div>
          <div className="flex-1 flex items-center justify-center px-4 pb-16">
            {step === 'site' && <div className="w-full max-w-xl text-center" data-testid="site-step">
              <h1 className="text-3xl sm:text-5xl font-bold tracking-tight text-[var(--ink)]">What&apos;s your website?</h1>
              <p className="text-[var(--ink-2)] mt-3">dazl learns your business from it and finds your first leads.</p>
              {error && <p className="text-sm mt-4 text-[var(--pink)]" role="alert">{error}</p>}
              <PlanInterestBox show={offersPlanInterest(error, billing)} state={planInterest} reason={refusedReason} onChange={changedPlanInterest} />
              {linkNote && <p className={`text-sm mt-4 ${linkNote.ok ? 'text-[var(--ink)]' : 'text-[var(--pink)]'}`} role="status" data-testid="google-link-note">{linkNote.text} <button type="button" className="underline ml-1" data-testid="google-link-note-dismiss" onClick={() => setLinkNote(null)}>Dismiss</button></p>}
              {linkNote && trialRefused && <div className="mt-4 text-left" data-testid="trial-refusal"><TrialRefusalNotice reason={trialRefused.reason} query={trialRefused.query} step="site" billing={billing} planInterest={planInterest} onPlanInterest={changedPlanInterest} text="Link Google to this account to read your site free (no card)." /></div>}
              <form onSubmit={readSite} className="mt-7 flex gap-2 rounded-2xl bg-white border border-[var(--line-2)] p-2 shadow-[0_12px_30px_-18px_rgba(42,10,36,.35)]">
                <input className="flex-1 min-w-0 bg-transparent px-3 text-lg outline-none" aria-label="Your website" placeholder="yourcompany.com" maxLength={200} value={website} onChange={e => setWebsite(e.target.value)} />
                <button className="btn-primary btn-lg" disabled={busy || website.trim().length < 4}>{busy ? 'Reading your site...' : 'Read my site'}</button>
              </form>
              {keptFill.website && website === keptFill.website && <p className="text-sm mt-3 text-[var(--ink-2)]" data-testid="kept-website-note">{KEPT_NOTE}</p>}
              <div className="mt-5 flex flex-col items-center gap-2 text-sm text-[var(--ink-2)]">
                <button type="button" className="min-h-11 px-2 hover:text-[var(--ink)]" disabled={busy} onClick={() => { setError(''); setManual(![sells, summary, who, industries, where, signals, sizes, exclude].some(v => v.trim())); setStep('brain') }}>No website? Describe your business yourself</button>
                <button type="button" className="min-h-11 px-2 text-xs text-[var(--ink-3)] hover:text-[var(--ink)]" onClick={() => setReady('home')}>Skip setup and show all options</button>
              </div>
            </div>}

            {step === 'building' && <div className="text-center" role="status" data-testid="building-step">
              <span className="inline-flex w-12 h-12 rounded-full bg-white border border-[var(--line)] items-center justify-center shadow-sm"><Icon name="spark" className="w-5 h-5 text-[var(--lav)] step-live" /></span>
              <p className="text-2xl sm:text-3xl font-bold tracking-tight mt-4">Building your brain</p>
              <p className="text-[var(--ink-2)] mt-1" data-testid="building-count">{shown > 0 ? `${shown} fact${shown === 1 ? '' : 's'} from ${readFrom || 'your site'}` : `Reading ${website.replace(/^https?:\/\//, '')}...`}</p>
            </div>}

            {step === 'review' && first && <FirstReview jobId={first.id} />}
            {step === 'ready' && <div className="w-full max-w-5xl" data-testid="ready-step">
              <div className="text-center">
                <span className="inline-flex w-14 h-14 rounded-full bg-[var(--lav-bg)] items-center justify-center"><Icon name="spark" className="w-6 h-6 text-[var(--lav)]" /></span>
                <h1 className="text-4xl sm:text-[52px] leading-tight font-bold tracking-tight mt-4 text-[#2a0a24]">Your brain is ready.</h1>
                {first?.marketNotice && <p className="text-sm mt-2" role="status">{first.marketNotice}</p>}
                <p className="text-[var(--ink-2)] text-lg mt-2" data-testid="ready-subhead">{f5 ? (f5Live ? 'dazl is finding your first leads now.' : f5Ready ? `dazl found ${f5Ready} lead${f5Ready === 1 ? '' : 's'} ready to contact.` : f5Found && ready ? `dazl found ${f5Found} lead${f5Found === 1 ? '' : 's'}; each needs a contact or more evidence before outreach.` : 'Your first play is done. See what it found.') : first?.status === 'done' ? (ready?.length ? `dazl found ${ready.length} lead${ready.length === 1 ? '' : 's'} ready to contact.` : readyLeads.length ? `dazl found ${readyLeads.length} lead${readyLeads.length === 1 ? '' : 's'}; each needs a contact or more evidence before outreach.` : 'Your first play is done. See what it found.') : active ? 'dazl is finding your first leads now.' : `dazl knows ${sells ? 'what you sell and ' : ''}who buys it. Review it, then find your first leads.`}</p>
                {/* dazl-qa#14: the first play's result says when it was cut short, here as on Leads */}
                {first?.status === 'done' && first.note && <div className="mt-4 max-w-xl mx-auto"><ScanDoneNotice notice={first.note} /></div>}
              </div>
              {error && <p className="text-sm mt-4 text-center text-[var(--pink)]" role="alert">{error}</p>}
              <div className="max-w-xl mx-auto"><PlanInterestBox show={offersPlanInterest(error, billing)} state={planInterest} reason={refusedReason} onChange={changedPlanInterest} /></div>
              {linkNote && <p className={`text-sm mt-4 text-center ${linkNote.ok ? 'text-[var(--ink)]' : 'text-[var(--pink)]'}`} role="status" data-testid="google-link-note">{linkNote.text}{linkNote.ok && ask.trim() ? ' Your search is ready: run it.' : ''} <button type="button" className="underline ml-1" data-testid="google-link-note-dismiss" onClick={() => setLinkNote(null)}>Dismiss</button></p>}
              {trialRefused && <div className="mt-4 max-w-xl mx-auto" data-testid="trial-refusal"><TrialRefusalNotice reason={trialRefused.reason} query={trialRefused.query} step="ready" billing={billing} planInterest={planInterest} onPlanInterest={changedPlanInterest} /></div>}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-5 mt-9">
                <section className="onb-card p-5 sm:p-8 flex flex-col min-w-0" data-testid="ready-plan">
                  <h2 className="text-xl font-bold tracking-tight">{trialLeft > 0 && usage?.trial ? trialCountText(usage.trial) : hasKey ? 'Search allowance' : usage?.trial ? trialSummary(usage.trial, billing).text : 'Search availability'}</h2>
                  <PlanInterestBox show={!!usage?.trial && trialLeft === 0 && !hasKey && offersPlanInterest(trialSummary(usage.trial, billing).text, billing)} state={planInterest} reason={usage?.trial?.blocked} onChange={changedPlanInterest} />
                  <ul className="mt-5 space-y-3 text-[15px]">
                    {['Finds companies with a dated, public reason to buy', 'Every lead links to the page it came from', 'Leads that fail a check are held for your review', 'Emails go from your own Gmail; autopilot is off unless you turn it on'].map(t => <li key={t} className="flex gap-3"><span className="mt-0.5 inline-flex w-5 h-5 shrink-0 rounded-full bg-[var(--mint-bg)] items-center justify-center"><Icon name="check" className="w-3 h-3 text-[var(--live)]" /></span>{t}</li>)}
                  </ul>
                  {/* Keyless with no trial searches: the key form is up front, before any commitment - the CTA below
                      does not promise a search this account cannot start (the server fails closed, but the button
                      must not rely on that). A trial account (trialLeft > 0) keeps the plain CTA. */}
                  {poolUnknown && !first && <p className="mt-5 text-sm text-[var(--ink-2)]">Could not check your search allowance. <button type="button" className="underline" data-testid="usage-retry" onClick={() => void loadUsage()}>Try again</button></p>}
                  {!hasKey && (needKey || noPool) && !poolUnknown && <div className="mt-5"><KeyInline reason="Search is unavailable for this workspace right now." onSaved={() => { setNeedKey(false); setTrialRefused(null); setError(''); void loadUsage() }} /></div>}
                  <div className="mt-auto pt-7">
                    {/* Submits the one sentence on the right (typed, or the top suggestion as shown there). */}
                    {!first ? (noPool || poolUnknown ? null
                      : <button type="submit" form="first-ask" className="btn-primary btn-lg w-full justify-center" disabled={busy || sentence.trim().length < 3 || !!trialRefused} data-testid="ready-cta">{busy ? 'Starting...' : 'Find my first leads'}</button>)
                      // Reaching out is offered only for leads that passed every check; otherwise the button says what is there.
                      // With leads on the ready bar, reaching out starts here: review them one by one (the review step).
                      : (f5 ? f5Ready > 0 : first.status === 'done' && (ready?.length ?? 0) > 0) ? <button type="button" className="btn-primary btn-lg w-full justify-center" onClick={() => setStep('review')} data-testid="ready-cta">Start reaching out</button>
                      : <a className="btn-primary btn-lg w-full justify-center" href={`/app/leads?job_id=${first.id}`} data-testid="ready-cta">{f5 ? (f5Live ? 'Watch it live' : f5Ready ? 'Start reaching out' : f5Found ? 'See what needs research' : 'See what happened')
                        : first.status === 'failed' ? 'See what happened'
                        : first.status !== 'done' ? 'Watch it live'
                        : !first.leads ? 'View results'
                        : ready?.length ? 'Start reaching out'
                        : readyLeads.length ? 'See what needs research'
                        : split && split.held.length ? 'Review held leads'
                        : 'View results'}</a>}
                    <button type="button" className="w-full mt-3 text-sm text-[var(--ink-2)] hover:text-[var(--ink)]" onClick={() => setStep('brain')}>Edit what dazl inferred</button>
                  </div>
                </section>
                {/* On a phone this card comes first: the sentence, then the live view and the leads, are what to look at. */}
                <section className="onb-card p-5 sm:p-8 min-w-0 order-first md:order-none" data-testid="first-customers">
                  <h2 className="text-xl font-bold tracking-tight" data-testid="first-heading">{!first ? 'Who do you want to find?'
                    : f5 ? (f5Live ? (f5.leads.length ? `${f5.leads.length} found - checking each one` : 'Finding your first leads')
                      : first.status === 'done' && !first.leads ? 'Checking which are ready to contact'
                      : f5Ready ? `${f5Ready} ready to contact${f5NeedResearch > 0 ? `, ${f5NeedResearch} need research` : ''}`
                      : f5Found ? `${f5Found} found - research needed before outreach`
                      : first.status === 'failed' || f5.reason === 'failed' ? 'This play could not finish' : 'No leads in this first play')
                    : active ? 'Finding your first leads'
                    : first.status === 'failed' ? 'This play could not finish'
                    : !first.leads ? 'Loading your first leads'
                    : ready?.length ? `${ready.length} ready to contact${readyLeads.length > ready.length ? `, ${readyLeads.length - ready.length} need research` : ''}`
                    : readyLeads.length ? `${readyLeads.length} found - research needed before outreach`
                    : split && split.held.length ? 'Leads held for your review'
                    : 'No leads in this first play'}</h2>
                  {first && <div className="text-sm text-[var(--ink-2)] mt-1" data-testid="first-submitted-target">
                    <div>Search request: {first.query}</div>
                    {first.reviewedTarget && <dl className="mt-2 grid gap-1" aria-label="Accepted target for this play">
                      {([
                        ['Buyer description', first.reviewedTarget.summary],
                        ['Buyer roles', first.reviewedTarget.who.join('; ')],
                        ['Locations', first.reviewedTarget.where.join('; ')],
                        ['Country', first.reviewedTarget.country ?? ''],
                        ['Industries', first.reviewedTarget.industries.join('; ')],
                        ['Buying signals', first.reviewedTarget.signals.join('; ')],
                        ['Company sizes', first.reviewedTarget.sizes.join('; ')],
                        ['Time window', first.reviewedTarget.window_days ? `${first.reviewedTarget.window_days} days` : ''],
                        ['Exclude', first.reviewedTarget.exclude.join('; ')],
                        ['Page language', first.reviewedTarget.language ?? ''],
                      ] as const).filter(([,v])=>v).map(([label,value])=><div key={label} className="flex gap-2">
                        <dt>{label}:</dt><dd>{value}</dd>
                      </div>)}
                    </dl>}
                  </div>}
                  {!first && <>
                    <p className="text-sm text-[var(--ink-2)] mt-1">It searches with what dazl inferred, exactly as shown. Edit it first if anything is off.</p>
                    {/* The same profile object the scan is sent with: nothing here is widened or re-split. */}
                    <dl className="mt-3 grid gap-1.5 text-xs" data-testid="ready-criteria">
                      {([['Who', profile.who], ['Industry', profile.industries], ['Where', profile.where], ['Size', profile.sizes], ['Signals', profile.signals], ['Skip', profile.exclude]] as const).filter(([, v]) => v.length).map(([k, v]) => <div key={k} className="flex gap-2 min-w-0"><dt className="w-14 shrink-0 text-[var(--ink-3)] pt-0.5">{k}</dt><dd className="flex flex-wrap gap-1 min-w-0" data-testid={`criteria-${k.toLowerCase()}`}>{v.map(x => <span key={x} className="pill pill-plain whitespace-normal break-words">{x}</span>)}</dd></div>)}
                    </dl>
                    {/* One sentence. It starts as the top suggestion, so the website stays the only thing typed; a click on a
                        suggestion starts that one at once. */}
                    <form id="first-ask" className="mt-5" onSubmit={e => { e.preventDefault(); if (!noPool && !poolUnknown && !trialRefused) void reviewOrStart(sentence, true) }}>
                      <label className="block text-sm font-semibold" htmlFor="first-ask-input">Describe who you want in one sentence</label>
                      <textarea id="first-ask-input" className="field w-full mt-2 text-[15px]" rows={2} maxLength={300} value={sentence} data-testid="first-ask"
                        onChange={e => { setAsk(e.target.value); setAskIsSuggestion(false); setTrialRefused(null); setLinkNote(null) }} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }} />
                    </form>
                    {claudeSearchOption}
                    <OptionalRegistryNote />
                    <p className="text-xs text-[var(--ink-3)] mt-3">Or start with one of these:</p>
                    <div className="mt-2 flex flex-col gap-2">
                      {plays.slice(0, 3).map(p => <button key={p} type="button" disabled={busy || noPool || poolUnknown || !!trialRefused} className="chip w-full justify-between text-left" onClick={() => { setAsk(p); setAskIsSuggestion(true); setLinkNote(null); if (!noPool && !poolUnknown) void start(p, true) }} data-testid="first-play"><span className="min-w-0 break-words">{p}</span><Icon name="arrow" className="w-4 h-4 shrink-0 text-[var(--ink-3)]" /></button>)}
                    </div>
                  </>}
                  {/* Live: which source is being read and how many candidates so far, from the scan's own progress record. */}
                  {f5Live && <div className="mt-4" data-testid="first-progress">
                    <p className="text-sm font-semibold" data-testid="live-now">{readingNow.length ? `Reading ${readingNow.join(' and ')}...` : f5.enriching ? 'Checking each lead and looking up who to contact...' : 'Starting the sources...'}</p>
                    <p className="text-xs text-[var(--ink-2)] mt-0.5" data-testid="live-candidates">{candidatesSoFar == null ? 'Counting candidates...' : `${candidatesSoFar} candidate${candidatesSoFar === 1 ? '' : 's'} found so far`}</p>
                    {f5.sources.length > 0 && <ul className="mt-3 divide-y divide-[var(--line)] text-sm" aria-label="Sources">
                      {f5.sources.map(x => <li key={x.source} className="flex items-center justify-between gap-3 py-2" data-testid="live-source" data-state={x.state}>
                        <span className="min-w-0 truncate">{sourceName(x.source)}</span>
                        <span className={`shrink-0 text-xs ${x.state === 'running' ? 'live-dot' : 'text-[var(--ink-2)]'}`}>{stateText(x as SourceProgress)}{x.candidates != null && x.state !== 'running' ? ` · ${x.candidates}` : ''}</span>
                      </li>)}
                    </ul>}
                  </div>}
                  {/* The first leads as they are verified (still being checked while the scan finishes). */}
                  {f5 && f5.leads.length > 0 && <ul className="mt-4 grid gap-2" aria-label="First leads">
                    {f5.leads.map(l => <li key={l.id} className="rounded-[10px] border border-[var(--line)] bg-white p-3" data-testid="first-lead">
                      <div className="flex items-start justify-between gap-2"><span className="min-w-0 font-semibold text-sm break-words">{l.company}{l.name ? <span className="font-normal text-[var(--ink-2)]"> · {l.name}</span> : null}</span>
                        {/* Ready only on the ready bar (approve gate, full row); everything else needs research. */}
                        {f5Live || l.provisional || !ready ? <Pill tone="peach">checking</Pill> : readyIds.has(l.id) ? <Pill tone="mint">ready to contact</Pill> : <Pill tone="grey">needs research</Pill>}</div>
                      <p className="text-sm text-[var(--ink-2)] mt-1 line-clamp-2 break-words">{l.signal}</p>
                      {!f5Live && !l.provisional && first?.leads && (() => { const row = fullRow(l.id); const p = row ? buyerOf(row) : null
                        return p ? <p className="text-sm mt-1.5" data-testid="first-lead-person"><span className="font-medium">{p.name}</span><span className="text-[var(--ink-2)]"> · {p.title}</span>{p.linkedin ? <> · <a className="underline" href={p.linkedin} target="_blank" rel="noopener noreferrer nofollow">LinkedIn</a></> : p.source ? <> · <a className="underline" href={p.source} target="_blank" rel="noopener noreferrer nofollow">source</a></> : null}<span className="text-xs text-[var(--ink-3)]"> ({personBasis(p)})</span></p>
                          : <p className="text-sm mt-1.5 text-[var(--ink-2)]" data-testid="first-lead-person" data-empty="true">{NO_BUYER} · <a className="underline" href={`/app/leads?job_id=${first.id}`}>Find contact</a></p> })()}
                      {!f5Live && ready && !readyIds.has(l.id) && <p className="text-xs mt-1.5 text-[var(--ink-2)]" data-testid="lead-gap">To contact: {gapOf(l.id)}</p>}
                      {!f5Live && ready && readyIds.has(l.id) && l.fit_pct != null && <p className="text-xs mt-1.5 text-[var(--ink-2)]">fit {l.fit_pct}%</p>}
                      <p className="text-xs mt-1.5 flex flex-wrap gap-x-2"><a className="underline" href={l.source_url} target="_blank" rel="noopener noreferrer nofollow">{host(l.source_url)}</a>{l.event_date ? <span>{day(l.event_date)}</span> : l.published_at ? <span>published {day(l.published_at)}</span> : null}</p>
                    </li>)}
                  </ul>}
                  {f5 && !f5Live && f5Found === 0 && <p className="text-sm text-[var(--ink-2)] mt-4" data-testid="f5-message">{f5.message}</p>}
                  {!first?.claudeSearch && f5 && !f5Live && f5.can_continue && f5.next && <a className="btn-ghost btn-sm mt-4 inline-flex" href={`/app/leads?q=${encodeURIComponent(first!.query)}`} data-testid="search-wider">{f5.next.label}</a>}
                  {!f5 && active && <div className="mt-4" data-testid="first-progress"><Stepper steps={[
                    { label: 'Read your brain and play', state: first!.status === 'pending' ? 'live' : 'done', note: first!.status === 'pending' ? 'Queued' : undefined },
                    { label: 'Search and read sources', state: first!.status === 'running' ? 'live' : first!.status === 'pending' ? 'todo' : 'done', note: first!.status === 'running' ? 'Searching...' : undefined },
                    { label: 'Check fit and find contacts', state: first!.status === 'enriching' ? 'live' : 'todo' },
                  ]} /></div>}
                  {!f5 && first?.status === 'done' && !first.leads && <p className="text-sm text-[var(--ink-2)] mt-4">Loading your leads...</p>}
                  {!f5 && first?.status === 'done' && first.leads && <>
                    {readyLeads.length > 0 ? <ul className="mt-4 divide-y divide-[var(--line)]" aria-label="First leads">
                      {readyLeads.slice(0, FIRST).map(l => { const p = person(l); return <li key={l.id} className="flex items-center gap-3 py-3" data-testid="first-lead">
                        <Avatar name={p.name} size={36} />
                        <span className="min-w-0 flex-1"><span className="block font-semibold text-sm truncate">{p.name}</span><span className="block text-xs text-[var(--ink-2)] truncate">{p.line}</span></span>
                        {readyIds.has(l.id) ? <Pill tone="mint">ready to contact</Pill> : <span title={gapOf(l.id) ?? ''}><Pill tone="grey">needs research</Pill></span>}
                      </li> })}
                    </ul> : <p className="text-sm text-[var(--ink-2)] mt-4">No lead passed every check in this first play yet.</p>}
                    {(ready?.length ?? 0) < FIRST && <p className="text-xs text-[var(--ink-2)] mt-3">{ready?.length ?? 0} ready to contact{readyLeads.length > (ready?.length ?? 0) ? `, ${readyLeads.length - (ready?.length ?? 0)} need research` : ''}{split && split.held.length ? `, ${split.held.length} held for your review` : ''}. <a className="underline" href={`/app/leads?job_id=${first.id}`}>See them in Leads</a></p>}
                  </>}
                  {first?.status === 'failed' && !f5 && <p className="text-sm mt-4">This play could not finish. <button type="button" className="underline" onClick={() => setFirst(null)}>Try another</button></p>}
                </section>
              </div>
            </div>}
          </div>
        </div>
      </div>
    )
  }

  const dot = (s: Step, n: number, label: string) => <li className={`flex items-center gap-2 ${step === s ? 'text-[#111] font-medium' : 'text-[#888]'}`}><span className={`w-6 h-6 rounded-full text-xs flex items-center justify-center ${step === s ? 'bg-[#111] text-white' : 'bg-black/5'}`}>{n}</span>{label}</li>
  return (
    <div className="max-w-2xl">
      <ol className="flex flex-wrap gap-x-6 gap-y-2 text-sm mb-6" aria-label="Setup steps">{dot('site', 1, 'Your website')}{dot('brain', 2, 'What you sell')}{dot('ask', 3, 'Who to find')}</ol>
      {error && <p className="text-sm text-[#111] border-l-2 border-[#111] pl-3 mb-4" role="alert">{error}</p>}
      <div className="mb-4 empty:hidden"><PlanInterestBox show={offersPlanInterest(error, billing)} state={planInterest} reason={refusedReason} onChange={changedPlanInterest} /></div>
      {linkNote && <p className="text-sm text-[#111] border-l-2 border-[#111] pl-3 mb-4" role="status" data-testid="google-link-note">{linkNote.text}{linkNote.ok && ask.trim() ? ' Your search is ready: run it.' : ''} <button type="button" className="underline ml-1" data-testid="google-link-note-dismiss" onClick={() => setLinkNote(null)}>Dismiss</button></p>}
      {trialRefused && <div className="mb-4" data-testid="trial-refusal"><TrialRefusalNotice reason={trialRefused.reason} query={trialRefused.query} step="ask" billing={billing} planInterest={planInterest} onPlanInterest={changedPlanInterest} /></div>}

      {step === 'brain' && <form onSubmit={saveBrain} className="card p-6 flex flex-col gap-3 text-sm">
        <h2 className="text-xl font-semibold">{freeRead ? `We read ${freeRead.site} - here is what the page itself says` : manual ? 'Tell us what you sell and who buys it' : 'Here\'s what we think you sell and who buys it'}</h2>
        <p className="text-[#555]">{freeRead ? 'No AI was used for this read: these are the page\'s own words, nothing inferred. Fill in the rest yourself.' : `${manual ? 'Nothing was read from a website, so these start empty. Fill them in.' : `${readFrom ? `Drafted from ${readFrom}. ` : ''}Edit anything that is off.`} Saved to your account; your first search uses all of it.`}</p>
        {freeRead && <div className="rounded-[10px] border border-[#e5e5e5] bg-white p-3" data-testid="free-site-read">
          {freeRead.facts.length === 0
            ? <p className="text-[#555]">The page did not state a title or description in readable HTML.</p>
            : <ul className="flex flex-col gap-2">{freeRead.facts.map((fact, i) => <li key={i}><span className="text-xs uppercase tracking-wide text-[#666]">{fact.kind === 'title' ? 'Page title' : 'Page description'}</span><br />{fact.text} <a className="underline text-xs" href={fact.source} target="_blank" rel="noreferrer">source</a></li>)}</ul>}
        </div>}
        {/* #1095: a password account is told how to link Google (the free read's guard), never "sign in with Google" */}
        {freeRead && !hasKey && freeRead.trial === 'google_required' && <div className="mb-1" data-testid="site-read-trial-refusal"><TrialRefusalNotice reason="google_required" query="" step="site" billing={billing} planInterest={planInterest} onPlanInterest={changedPlanInterest} text="Link Google to this account to read your site free (no card)." /></div>}
        {freeRead && !hasKey && <p data-testid="site-read-reason">{siteReadReason(freeRead.trial ?? null)}</p>}
        {asResearchBlock(research) && <ResearchReview research={asResearchBlock(research)!} onChange={r => setResearch(r)} onAdd={(f, t) => { const set = { who: setWho, industries: setIndustries, sizes: setSizes, where: setWhere, exclude: setExclude }[f]; set(prev => prev ? `${prev}; ${t}` : t) }} onRemove={(f, t) => { const set = { who: setWho, industries: setIndustries, sizes: setSizes, where: setWhere, exclude: setExclude }[f]; const target = t.replace(/\s+/g, ' ').trim().toLowerCase(); set(prev => prev.split(';').map(x => x.trim()).filter(x => x && x.replace(/\s+/g, ' ').toLowerCase() !== target).join('; ')) }} onOfferPick={n => setSells(n)} />}
        <label className="flex flex-col gap-1">Business name <span className="text-xs text-[#666]">used in your email drafts</span><input className="field" maxLength={150} value={bizName} onChange={e => setBizName(e.target.value)} /></label>
        <label className="flex flex-col gap-1">What you sell<input className="field" required minLength={3} maxLength={SELLS_MAX} value={sells} onChange={e => setSells(e.target.value)} placeholder="e.g. Scheduling software for dental practices" />{keptFill.sells && sells === keptFill.sells && <span className="text-xs text-[#666]" data-testid="kept-sells-note">{KEPT_NOTE}</span>}</label>
        <label className="flex flex-col gap-1">Who buys it<textarea className="field" rows={2} maxLength={400} value={summary} onChange={e => setSummary(e.target.value)} placeholder="e.g. Independent dental practices with 2-10 chairs" /></label>
        <label className="flex flex-col gap-1">Buyer roles <span className="text-xs text-[#666]">separate with ;</span><input className="field" value={who} onChange={e => setWho(e.target.value)} placeholder="Practice owner, Office manager" /></label>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1">Industries<input className="field" value={industries} onChange={e => setIndustries(e.target.value)} placeholder="Dental" /></label>
          <label className="flex flex-col gap-1">Where<input className="field" value={where} onChange={e => setWhere(e.target.value)} placeholder="Ohio" /></label>
        </div>
        <label className="flex flex-col gap-1">Signs they need you now <span className="text-xs text-[#666]">public events, separate with ;</span><input className="field" value={signals} onChange={e => setSignals(e.target.value)} placeholder="Opened a new location, hiring front-desk staff" /></label>
        <div className="grid sm:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1">Company sizes <span className="text-xs text-[#666]">optional</span><input className="field" value={sizes} onChange={e => setSizes(e.target.value)} placeholder="2-50 employees" /></label>
          <label className="flex flex-col gap-1">Skip <span className="text-xs text-[#666]">optional</span><input className="field" value={exclude} onChange={e => setExclude(e.target.value)} placeholder="Dental schools, chains" /></label>
        </div>
        <div className="flex gap-3 items-center mt-1">
          <button className="btn-primary" disabled={busy || sells.trim().length < 3}>{busy ? 'Saving...' : 'Looks right, continue'}</button>
          <button type="button" className="text-xs underline text-[#555]" onClick={() => setStep('site')}>Back</button>
        </div>
      </form>}

      {step === 'ask' && <form onSubmit={run} className="card px-5 py-8 sm:px-10 sm:py-10 flex flex-col gap-4 text-sm">
        <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-center"><label htmlFor="ask">Who do you want to find?</label></h2>
        {claudeSearchOption}
        <div className="ask">
          <textarea id="ask" rows={2} required minLength={3} maxLength={600} placeholder="Find people who..." value={ask} onChange={e => { setAsk(e.target.value); setAskIsSuggestion(false); setTrialRefused(null); setLinkNote(null) }} />
          <button className="btn-primary send" disabled={busy || ask.trim().length < 3 || !!trialRefused}><Icon name="arrow" className="w-4 h-4 -rotate-90" /><span className="sr-only">{busy ? 'Starting...' : 'Find leads'}</span></button>
        </div>
        <div className="flex flex-col gap-2" role="group" aria-label="Suggested plays">
          {plays.map(p => <button type="button" key={p} disabled={busy || !!trialRefused} onClick={() => { setAsk(p); setAskIsSuggestion(true); setLinkNote(null); void start(p) }} className="chip justify-between">{p}<Icon name="arrow" className="w-4 h-4 shrink-0 text-[var(--ink-3)]" /></button>)}
        </div>
        {needKey && !hasKey && <KeyInline reason="Search is unavailable for this workspace right now." onSaved={() => { setNeedKey(false); setTrialRefused(null); setError(''); void loadUsage() }} />}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button type="button" className="btn-ghost btn-sm" onClick={() => setStep('brain')}>Back</button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setStep('brain')}>Edit profile</button>
          <InfoTip label="The profile this search uses"><span aria-label="Search profile">Searched with your profile: {[profile.who.join(', '), profile.industries.join(', '), profile.where.length ? `in ${profile.where.join(', ')}` : 'any location', profile.sizes.join(', '), profile.exclude.length ? `skipping ${profile.exclude.join(', ')}` : ''].filter(Boolean).join(' · ')}.</span></InfoTip>
          {!needKey && !hasKey && trialLeft > 0 && usage?.trial && <span className="pill pill-mint ml-auto" data-testid="trial-left">{trialCountText(usage.trial)}</span>}
        </div>
      </form>}

      <button type="button" className="min-h-11 px-2 text-xs text-[#666] underline mt-6" onClick={() => setReady('home')}>Skip setup and show all options</button>
    </div>
  )
}
