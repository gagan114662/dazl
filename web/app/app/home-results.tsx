'use client'
// #1040: "Last 30 days" on Home - workspace totals, latest leads and replies. Counts come from
// GET /api/home/results (lib/outreach/home-results.ts); a read that fails says so, never a row of zeros.
import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { HomeResults } from '@/lib/outreach/home-results'
import type { HomeReady } from '@/lib/outreach/home-ready'
import { homeWindowHeading, homeWindowScope, latestLeadsCount } from '@/lib/outreach/hold-words'
import RetrySearch from './leads/retry-search'
import { unfinishedRuns, type UnfinishedRun } from '@/lib/scan/unfinished-runs'
import './home-results.css'

const REPLY_WORD: Record<string, string> = { positive: 'Interested', negative: 'Not interested', other: 'Replied', opt_out: 'Opted out', uncertain: 'Replied' }
const day = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

function UnfinishedSearches({ runs, jobs }: { runs: UnfinishedRun[]; jobs: unknown[] }) {
  // Use only the workspace's search text and the customer-safe outcome. Never print raw failure details.
  const briefs = new Map<string, string>()
  const retryable = new Set<string>()
  for (const job of jobs) {
    if (!job || typeof job !== 'object' || !('id' in job) || typeof job.id !== 'string' || !('query' in job) || typeof job.query !== 'string') continue
    const query = job.query.trim().replace(/\s+/g, ' ')
    briefs.set(job.id, query.length > 120 ? query.slice(0, 117).trimEnd() + '…' : query)
    // retrySearchBody refuses missing requests and unresolved charges. Offer a read-only review instead.
    if (query && (!('error' in job) || (job.error !== 'accounting_uncertain' && job.error !== 'accounting_failed'))) retryable.add(job.id)
  }
  // Explain each remedy once. The newest affected group comes first.
  const action = (u: UnfinishedRun) => !u.retry ? 'limit' : retryable.has(u.id) ? 'retry' : 'review'
  const groups = [...new Set(runs.map(action))]
  return (
    <details className="home-unfinished" data-testid="unfinished-runs">
      <summary>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 4v5h5M3 9a9 9 0 1 1 .4 7M12 7v5l3 2" />
        </svg>
        <span>{runs.length} recent {runs.length === 1 ? 'search' : 'searches'} didn’t finish</span>
      </summary>
      {groups.map(kind => {
        const rows = runs.filter(u => action(u) === kind)
        const reason = kind === 'limit'
          ? (rows.length === 1 ? 'This search hit its spending limit.' : 'These searches hit their spending limits.')
          : kind === 'review'
            ? 'Retry is unavailable. Review the original search before starting another.'
            : (rows.length === 1 ? 'A problem interrupted this search.' : 'A problem interrupted these searches.') + ' Retrying uses the original request.'
        return <div key={kind} className="home-group">
          <p id={`search-${kind}`}>{reason}</p>
          <ul aria-labelledby={`search-${kind}`}>
            {rows.map(u => {
              const at = new Date(u.at * 1000)
              const brief = briefs.get(u.id)
              return <li key={u.id} aria-labelledby={`brief-${u.id}`}>
                <div id={`brief-${u.id}`}>
                  {brief && <div className="home-brief">{brief}</div>}
                  {Number.isFinite(at.getTime()) && <time dateTime={at.toISOString()}>{at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</time>}
                </div>
                {kind === 'retry' && <RetrySearch jobId={u.id} label="Try again" className="home-action" wrap="home-retry" testid="unfinished-rerun" />}
                {kind === 'limit' && <a className="home-action" href={u.href} data-testid="unfinished-raise-limit">Contact us to raise it</a>}
                {kind === 'review' && <Link className="home-action" href={u.href} data-testid="unfinished-review">Review search</Link>}
              </li>
            })}
          </ul>
        </div>
      })}
      <Link href="/app/leads" className="home-history">View search history</Link>
    </details>
  )
}

export default function HomeResultsPanel() {
  const [r, setR] = useState<HomeResults | 'failed' | null>(null)
  // Ready leads (#1040 acceptance 1) come from their own read: it runs the Leads page's per-lead checks, so it may answer later
  const [ready, setReady] = useState<HomeReady | 'failed' | null>(null)
  useEffect(() => {
    void fetch('/api/home/ready').then(x => x.ok ? x.json() : Promise.reject(new Error(String(x.status))))
      .then(j => setReady(j && typeof j === 'object' && typeof j.ready === 'number' ? j as HomeReady : 'failed')).catch(() => setReady('failed'))
  }, [])
  useEffect(() => {
    void fetch('/api/home/results').then(x => x.ok ? x.json() : Promise.reject(new Error(String(x.status))))
      .then(j => setR(j && typeof j === 'object' && j.tiles ? j as HomeResults : 'failed')).catch(() => setR('failed'))
  }, [])
  // GetFoolish/dazl-qa#48: the searches that did not finish, from the list Past scans reads. The public home page sends a person here
  // ("previous activity") when a search fails, so the failed search and its reason are on this page. A read that fails lists none.
  const [jobs, setJobs] = useState<unknown[] | null>(null)
  useEffect(() => {
    void fetch('/api/scan/jobs').then(x => x.ok ? x.json() : Promise.reject(new Error(String(x.status))))
      .then(j => setJobs(j && typeof j === 'object' && Array.isArray(j.jobs) ? j.jobs : [])).catch(() => setJobs([]))
  }, [])
  if (r === null) return null
  if (r === 'failed') return <p className="home-notice" role="status" data-testid="results-unread">Your last 30 days could not be loaded. Refresh to retry.</p>
  const t = r.tiles
  const unfinished: UnfinishedRun[] = jobs ? unfinishedRuns(jobs, r.since) : []
  const readyScans = ready && ready !== 'failed' ? ready.scans ?? [] : []
  // The tile and every line open the list of checked leads (/app/leads/checked), which shows exactly the rows the number
  // counts, one company each, whether they sit in one scan or several. Each row there opens its own scan.
  const readyHref = readyScans.length > 0 ? '/app/leads/checked?why=ready' : '/app/leads/checked'
  // nothing at all in the window: no counts AND nothing to list (a stored reply is never hidden behind the empty state)
  const empty = t.leads === 0 && t.contacted === 0 && !t.replied && r.latest_leads.length === 0 && r.latest_replies.length === 0
  // null = unknown (reply reading is off): a dash read out as "unknown", never a 0 nobody observed
  // A tile with nothing in it is not shown (owner decision 2026-12-12): a row of zeros says nothing. Unknown (null) is not zero.
  const tile = (label: string, n: number | null, href: string, id: string) => n === 0 ? null : (
    <Link href={href} className="home-metric" data-testid={`tile-${id}`}>
      <span className="home-value">{n === null ? <><span aria-hidden="true">–</span><span className="sr-only">unknown</span></> : n}</span>
      <span>{label}</span>
    </Link>)
  // Nothing found, sent or failed yet: Home is the search field alone, with no headings, tiles or small print.
  if (empty && unfinished.length === 0) return null
  const noneReady = !!ready && ready !== 'failed' && ready.ready === 0
  return (
    <section className="home-results" aria-labelledby={empty ? undefined : 'h-results'} aria-label={empty ? 'Recent searches' : undefined} data-testid="home-results">
      {!empty && <>
        <h2 id="h-results" className="home-heading">{homeWindowHeading(r.window_days)}</h2>
        <p className="home-scope" data-testid="results-scope">{homeWindowScope(r.window_days)}</p>
        <div className="home-metrics">
          {!noneReady && <Link href={readyHref} className="home-metric home-ready" data-testid="tile-ready">
            {/* The count can only increase as checks finish. A failed read never means zero. */}
            <span className="home-value">
              {ready === null ? <><span aria-hidden="true">...</span><span className="sr-only">checking</span></>
                : ready === 'failed' ? <><span aria-hidden="true">–</span><span className="sr-only">could not be checked</span></>
                : <>{ready.ready}{ready.capped && <span className="home-atLeast"> or more</span>}</>}
            </span>
            <span>Ready leads</span>
            {ready === 'failed' && <small data-testid="ready-unread">Could not check. Refresh to retry.</small>}
            {readyScans.length > 1 && <small data-testid="ready-scans">In {readyScans.length} scans</small>}
            {ready && ready !== 'failed' && ready.capped && <small data-testid="ready-partial">First {ready.leads_checked} of {ready.leads_in_window} leads checked, newest scans first</small>}
          </Link>}
          {tile('Contacted', t.contacted, '/app/outreach', 'contacted')}
          {tile('Replied', t.replied, `/app/inbox?status=all&sent_since=${r.since}`, 'replied')}
          {tile('Interested', t.interested, `/app/inbox?status=all&class=positive&sent_since=${r.since}`, 'interested')}
        </div>
        {t.replied === null && <p className="home-notice" role="status" data-testid="reading-off">Gmail reply reading is off. Your reply counts are unknown, not zero. <Link href="/app/settings#gmail">Turn it on in Settings</Link>.</p>}
        <div className="home-activity">
          {r.latest_leads.length > 0 && <div className="home-column">
            <h3>Latest leads <span className="home-count" data-testid="new-leads">{latestLeadsCount(t.leads, ready)}</span></h3>
            <ul data-testid="latest-leads">
              {r.latest_leads.map(l => <li key={l.id}>
                <Link className="home-entry" href={`/app/leads?job_id=${l.job_id}`}>
                  <span>{l.company}</span> <time>{day(l.created_at)}</time>
                </Link>
              </li>)}
            </ul>
          </div>}
          {r.latest_replies.length > 0 && <div className="home-column">
            <h3>Latest replies</h3>
            <ul data-testid="latest-replies">
              {r.latest_replies.map((x, i) => <li key={`${x.thread_id}-${i}`}>
                <Link className="home-entry" href="/app/inbox?status=all">
                  <span>{x.company} <span className="home-reply">{REPLY_WORD[x.classification] ?? 'Replied'}</span></span>
                  <time>{day(x.received_at)}</time>
                </Link>
              </li>)}
            </ul>
          </div>}
        </div>
      </>}
      {unfinished.length > 0 && <UnfinishedSearches runs={unfinished} jobs={jobs ?? []} />}
    </section>
  )
}
