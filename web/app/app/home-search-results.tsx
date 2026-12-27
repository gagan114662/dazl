'use client'
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import type { DiscoverStateLead } from '@/lib/discover/card'
import { heldReason, type PreviewLead } from '@/lib/journey'
import { emailSourceUrl } from '@/lib/outreach/published-email'
import { leadCardDateLine } from '@/lib/scan/date-copy'
import { quoteNote, scanPollMs, statusFailLimit } from '@/lib/scan/leads-view'
import { liveProgressLine, parseLiveProgress } from '@/lib/scan/live-progress'
import type { ScanOutcome } from '@/lib/scan/scan-outcome'
import { plainResearchText } from './leads/plain-research-text'
import { readyRoutes } from './leads/ready-routes'
import { validProgress } from './leads/search-recovery'
import { sourceQuoteDisplay } from './leads/source-quote-display'
import StopSearch from './leads/stop-search'

type Result = PreviewLead & DiscoverStateLead & Parameters<typeof leadCardDateLine>[0] & {
  source_check?: { quote_match?: boolean } | null;
}
type Status = {
  job_id: string; status: 'pending' | 'running' | 'enriching' | 'done' | 'failed'; query?: string | null; lead_count?: number | null;
  error?: string | null; live?: unknown; outcome?: Pick<ScanOutcome, 'label' | 'detail'> | null; capacity_note?: string | null;
}
const ended = (status: Status['status']) => status === 'done' || status === 'failed'
const forbidden = (status: number) => [401, 403, 404].includes(status)

function validStatus(value: Status | null, job: string): value is Status {
  return value?.job_id === job && validProgress(value, job) &&
    [value.query, value.error, value.capacity_note].every(text => text == null || typeof text === 'string') &&
    (value.outcome == null || (typeof value.outcome.label === 'string' && (value.outcome.detail == null || typeof value.outcome.detail === 'string')))
}

function validResult(row: Result) {
  return typeof row?.id === 'string' && typeof row.company === 'string' && typeof row.signal === 'string' &&
    typeof row.source_url === 'string' && (row.evidence_excerpt == null || typeof row.evidence_excerpt === 'string') &&
    (row.enrichments == null || Array.isArray(row.enrichments))
}

function label(status: Status | null, stopped: boolean) {
  if (stopped || status?.error === 'cancelled' || status?.error === 'stopped_early') return 'You stopped this search.'
  switch (status?.status) {
    case 'pending': return 'This search is queued.'
    case 'running': return liveProgressLine(parseLiveProgress(JSON.stringify(status.live ?? null))) ?? 'Searching for leads and checking sources.'
    case 'enriching': return 'Finishing contact and fit checks.'
    case 'done': return status.outcome?.label || (status.lead_count === 0 ? 'Search complete. No leads saved.' : 'Search complete.')
    case 'failed': return status.outcome?.label || 'The search did not finish.'
    default: return 'Checking search progress…'
  }
}

export default function HomeSearchResults({ job, onQuery, onDenied, onNewSearch }: {
  job: string; onQuery: (query: string) => void; onDenied: () => void; onNewSearch: () => void;
}) {
  const [status, setStatus] = useState<Status | null>(null)
  const [results, setResults] = useState<{ status: Status['status']; rows: Result[] } | null>(null)
  const [keptOnStop, setKeptOnStop] = useState<number | null>(null)
  const [statusError, setStatusError] = useState(false)
  const [rowsError, setRowsError] = useState(false)
  const [denied, setDenied] = useState(false)
  const [revision, retry] = useState(0)
  const focus = useRef<HTMLDivElement>(null)
  const stopped = keptOnStop !== null
  const active = status && !ended(status.status) && !stopped && !denied
  const cancellable = active && (status.status === 'pending' || status.status === 'running')
  const rows = status && results?.status === status.status && (!stopped || ended(status.status)) ? results.rows : null
  const saved = keptOnStop ?? status?.lead_count
  const preview = rows?.filter(row => !row.quarantined_at).slice(0, 3) ?? []

  useEffect(() => { focus.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let misses = 0
    const query = `job_id=${job}`
    const deny = () => { setDenied(true); setStatus(null); setResults(null); setKeptOnStop(null); onQuery(''); onDenied() }
    function read(path: string) {
      return fetch(`${path}?${query}`, { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
    }
    async function poll() {
      let snapshot: Status | null = null
      try {
        const response = await read('/api/scan/status')
        if (signal.aborted) return
        if (forbidden(response.status)) return deny()
        const json = response.ok ? await response.json() : null
        if (signal.aborted) return
        if (!validStatus(json, job)) throw new Error('Unconfirmed progress')
        snapshot = json
        misses = 0
        setStatus(snapshot); setStatusError(false); setDenied(false)
        if (typeof snapshot.query === 'string') onQuery(snapshot.query)
      } catch {
        if (signal.aborted) return
        setStatusError(true); setStatus(null); setResults(null)
        if (++misses >= statusFailLimit('')) return
      }
      if (snapshot) {
        try {
          const response = await read('/api/leads')
          if (signal.aborted) return
          if (forbidden(response.status)) return deny()
          const result = response.ok ? await response.json() : null
          if (signal.aborted) return
          if (result?.job_id !== job || !validProgress(result, job) || result.status !== snapshot.status ||
            !Array.isArray(result.leads) || !result.leads.every(validResult)) throw new Error('Unconfirmed results')
          setResults({ status: snapshot.status, rows: result.leads }); setRowsError(false)
        } catch { if (!signal.aborted) { setResults(null); setRowsError(true) } }
      }
      if (!signal.aborted && (!snapshot || !ended(snapshot.status))) timer = setTimeout(poll, scanPollMs(snapshot?.status ?? ''))
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [job, onDenied, onQuery, revision])

  useEffect(() => {
    // Another tab can switch the shared session, even after this search ended and polling stopped.
    const recheck = () => {
      if (document.visibilityState !== 'visible') return
      setStatus(null); setResults(null); onQuery(''); retry(n => n + 1)
    }
    document.addEventListener('visibilitychange', recheck)
    const restored = (event: PageTransitionEvent) => { if (event.persisted) recheck() }
    window.addEventListener('pageshow', restored)
    return () => {
      document.removeEventListener('visibilitychange', recheck)
      window.removeEventListener('pageshow', restored)
    }
  }, [onQuery])

  return <section className="home-search-results" aria-label="Current search" data-testid="home-search-results">
    {active && <div className="home-search-wave" aria-hidden="true">{Array.from({ length: 19 }, (_, i) => <span key={i} style={{ '--bar': i } as CSSProperties} />)}</div>}
    <div role="status" tabIndex={-1} ref={focus}>
      <p className="font-semibold">{denied ? 'This search isn’t available in this workspace.' : !stopped && statusError ? 'Could not read search progress.' : label(status, stopped)}</p>
      {!denied && keptOnStop !== null && keptOnStop > 0 && <p className="text-sm text-[var(--ink-2)]">We kept {keptOnStop === 1 ? 'one lead' : `${keptOnStop} leads`}. Review the saved results below.</p>}
      {!denied && status?.outcome?.detail && !active && !stopped && <p className="text-sm text-[var(--ink-2)]">{status.outcome.detail}</p>}
      {active && status.capacity_note && <p className="text-sm text-[var(--ink-2)]">{status.capacity_note}</p>}
      {!denied && (status || statusError || stopped) && <p className="text-sm text-[var(--ink-2)]" data-testid="home-search-counts">
        {saved != null ? `${saved} saved` : 'Saved count unavailable'} · {rows ? `${readyRoutes(rows).ready} Ready` : 'Ready count unavailable'}
      </p>}
    </div>
    {!denied && rowsError && !statusError && <p className="text-sm mt-2" role="alert">Could not load the saved leads.</p>}
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {cancellable && <StopSearch jobId={job} onStopped={kept => { setKeptOnStop(kept); setResults(null); retry(n => n + 1); focus.current?.focus() }} />}
      {!denied && <a className="btn-ghost inline-flex items-center" href={`/app/leads?job_id=${job}`}>Open Leads</a>}
      {!denied && (statusError || rowsError) && <button type="button" className="btn-ghost" onClick={() => retry(n => n + 1)}>Check again</button>}
      {(denied || stopped || (status && ended(status.status))) && <button type="button" className="btn-ghost" onClick={onNewSearch}>New search</button>}
    </div>
    {preview.length > 0 && <div className="mt-4 grid gap-2">
      <h2>Lead preview</h2>
      {preview.map(row => {
        const ready = readyRoutes([row]).ready === 1
        const hold = ready ? null : heldReason(row)
        const source = emailSourceUrl(row.source_url)
        return <article className="card px-4 py-3" key={row.id}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3>{row.company}</h3>
            <span className={ready ? 'badge !bg-[var(--mint-bg)] !text-[var(--mint)]' : 'badge'}>{ready ? 'Ready' : 'Not Ready'}</span>
          </div>
          <p className="text-sm text-[var(--ink-2)] mt-1">{ready ? 'Confirmed work email' : hold || 'Review contact and evidence in Leads'}</p>
          <details>
            <summary>Show proof<span className="sr-only"> for {row.company}</span></summary>
            <p>{plainResearchText(row.signal) ?? 'Signal details need checking.'}</p>
            {row.evidence_excerpt && <blockquote className="mt-2 text-sm">{row.human_confirmed_at ? quoteNote(row.source_check?.quote_match).prefix : ''}“{sourceQuoteDisplay(row.evidence_excerpt)}”</blockquote>}
            <p className="text-sm text-[var(--ink-2)] mt-1">{leadCardDateLine(row)}</p>
            {source ? <a className="inline-flex items-center min-h-11 underline underline-offset-2" href={source} target="_blank" rel="noopener noreferrer nofollow">Open source</a> : <p className="text-sm mt-2">Source link unavailable.</p>}
          </details>
        </article>
      })}
    </div>}
  </section>
}
