'use client'
// #1040: "Last 30 days" on Home - workspace totals, latest leads and replies. Counts come from
// GET /api/home/results (lib/outreach/home-results.ts); a read that fails says so, never a row of zeros.
import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { HomeResults } from '@/lib/outreach/home-results'
import type { HomeReady } from '@/lib/outreach/home-ready'
import { homeWindowHeading, homeWindowScope, latestLeadsCount } from '@/lib/outreach/hold-words'
import { signalLabel, bySignalFootnote } from '@/lib/outreach/signal-label'
import RetrySearch from './leads/retry-search'
import { unfinishedRuns, type UnfinishedRun } from '@/lib/scan/unfinished-runs'
import './home-results.css'

const REPLY_WORD: Record<string, string> = { positive: 'Interested', negative: 'Not interested', other: 'Replied', opt_out: 'Opted out', uncertain: 'Replied' }

function ActivityDate({ event, seconds }: { event: 'Added' | 'Received'; seconds: number }) {
  const at = new Date(seconds * 1000)
  if (!Number.isFinite(at.getTime())) return null
  return <time dateTime={at.toISOString()} title={at.toLocaleString()}>
    {event} {at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
  </time>
}

function MetricArrow() {
  return <svg className="home-metric-arrow" aria-hidden="true" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M3 10h13m-5-5 5 5-5 5" />
  </svg>
}

function UnfinishedSearches({ runs, jobs }: { runs: UnfinishedRun[]; jobs: unknown[] }) {
  // Use only the workspace's search text and the customer-safe outcome. Never print raw failure details.
  const briefs = new Map<string, string>()
  const retryable = new Set<string>()
  for (const job of jobs) {
    if (!job || typeof job !== 'object' || !('id' in job) || typeof job.id !== 'string' || !('query' in job) || typeof job.query !== 'string') continue
    const query = job.query.trim().replace(/\s+/g, ' ')
    briefs.set(job.id, query.length > 120 ? query.slice(0, 117).trimEnd() + '…' : query)
    // Only the server says whether Try again has a saved request to send.
    // An older response without the flag still lets the member review the search.
    if (job.query && 'can_retry' in job && job.can_retry === true &&
        (!('error' in job) || job.error !== 'discovery_save_failed')) retryable.add(job.id)
  }
  // Explain each remedy once. The newest affected group comes first.
  const action = (u: UnfinishedRun) => u.save_failed ? 'storage' : !u.retry ? 'limit' : retryable.has(u.id) ? 'retry' : 'review'
  const groups = [...new Set(runs.map(action))]
  return (
    <details className="home-unfinished" data-testid="unfinished-runs">
      <summary>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 4v5h5M3 9a9 9 0 1 1 .4 7M12 7v5l3 2" />
        </svg>
        {groups.includes('storage')
          ? <span>{runs.length} recent {runs.length === 1 ? 'search needs' : 'searches need'} attention</span>
          : <span>{runs.length} recent {runs.length === 1 ? 'search' : 'searches'} didn’t finish</span>}
      </summary>
      {groups.map(kind => {
        const rows = runs.filter(u => action(u) === kind)
        // A review row with a request shown came from an answer without the Try again flag, so its reason is not known.
        const reason = kind === 'storage' ? rows[0].text : kind === 'limit'
          ? (rows.length === 1 ? 'This search hit its spending limit.' : 'These searches hit their spending limits.')
          : kind === 'review'
            ? rows.some(u => briefs.get(u.id)) ? 'Review the original search before starting another.'
              : rows.length === 1 ? 'This search was saved without its request, so it can’t run again. Review it, then start a new search.'
                : 'These searches were saved without their requests, so they can’t run again. Review them, then start a new search.'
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
                  {u.note && <div data-testid="free-search-not-used">{u.note}</div>}
                </div>
                {kind === 'retry' && <RetrySearch jobId={u.id} label="Try again" className="home-action" wrap="home-retry" testid="unfinished-rerun" />}
                {kind === 'limit' && <a className="home-action" href={u.href} data-testid="unfinished-raise-limit">Contact us to raise it</a>}
                {(kind === 'review' || kind === 'storage') && <Link className="home-action" href={u.href} data-testid="unfinished-review">Review search</Link>}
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
  const [jobs, setJobs] = useState<unknown[] | 'failed' | null>(null)
  useEffect(() => {
    void fetch('/api/scan/jobs').then(x => x.ok ? x.json() : Promise.reject(new Error(String(x.status))))
      .then(j => setJobs(j && typeof j === 'object' && Array.isArray(j.jobs) ? j.jobs : [])).catch(() => setJobs('failed'))
  }, [])
  if (r === null) return null
  if (r === 'failed') return <p className="home-notice" role="status" data-testid="results-unread">Your last 30 days could not be loaded. Refresh to retry.</p>
  const t = r.tiles
  const unfinished: UnfinishedRun[] = Array.isArray(jobs) ? unfinishedRuns(jobs, r.since) : []
  const readyScans = ready && ready !== 'failed' ? ready.scans ?? [] : []
  // The verdict belongs to one winning lead per company. A later search can find the same company
  // without clearing its checks, so a company name alone must never authorize a readiness label.
  const checked = ready && ready !== 'failed' ? ready : null
  const isReady = (lead: HomeResults['latest_leads'][number]) => checked && checked.ready > 0 && Array.isArray(checked.companies) &&
    checked.companies.some(c => c.ready === true && c.lead_id === lead.id && c.job_id === lead.job_id)
  const partial = checked?.capped && <span data-testid="ready-partial">First {checked.leads_checked} of {checked.leads_in_window} leads checked, newest scans first</span>
  const readyHref = readyScans.length > 0 ? '/app/leads/checked?why=ready' : '/app/leads/checked'
  // nothing at all in the window: no counts AND nothing to list (a stored reply is never hidden behind the empty state)
  const empty = t.leads === 0 && t.contacted === 0 && !t.replied && r.latest_leads.length === 0 && r.latest_replies.length === 0
  // null = unknown (reply reading is off): a dash read out as "unknown", never a 0 nobody observed
  // A tile with nothing in it is not shown (owner decision 2026-12-12): a row of zeros says nothing. Unknown (null) is not zero.
  const tile = (label: string, n: number | null, href: string, id: string, detail: string) => n === 0 ? null : (
    <Link href={href} className="home-metric" data-testid={`tile-${id}`} title={detail}>
      <span className="home-value">{n === null ? <><span aria-hidden="true">–</span><span className="sr-only">unknown</span></> : n}</span>
      <span className="home-label">{label}</span>
      <MetricArrow />
    </Link>)
  // A failed history read is unknown, never an empty workspace: do not invite a duplicate search.
  if (empty && jobs === 'failed') return <p className="home-notice" role="status" data-testid="history-unread">Recent search history could not be loaded. Refresh to retry.</p>
  // An empty Home keeps the search field as its next step.
  if (empty && unfinished.length === 0) return null
  const noneReady = !!ready && ready !== 'failed' && ready.ready === 0
  return (
    <section className="home-results" aria-labelledby={empty ? undefined : 'h-results'} aria-label={empty ? 'Recent searches' : undefined} data-testid="home-results">
      {!empty && <>
        <h2 id="h-results" className="home-heading">{homeWindowHeading(r.window_days)}</h2>
        <p className="home-scope" data-testid="results-scope">{homeWindowScope(r.window_days)}</p>
        <div className="home-metrics">
          {!noneReady && <Link href={readyHref} className="home-metric home-ready" data-testid="tile-ready" title={readyScans.length ? 'View leads that passed the readiness checks' : 'View checked leads'}>
            {/* The count can only increase as checks finish. A failed read never means zero. */}
            <span className="home-value">
              {ready === null ? <><span aria-hidden="true">...</span><span className="sr-only">checking</span></>
                : ready === 'failed' ? <><span aria-hidden="true">–</span><span className="sr-only">could not be checked</span></>
                : <>{ready.ready}{ready.capped && <span className="home-atLeast"> or more</span>}</>}
            </span>
            <span className="home-label">Ready leads</span>
            <MetricArrow />
            {ready === 'failed' && <small data-testid="ready-unread">Could not check. Refresh to retry.</small>}
            {readyScans.length > 1 && <small data-testid="ready-scans">In {readyScans.length} scans</small>}
            {partial && <small>{partial}</small>}
          </Link>}
          {tile('Contacted', t.contacted, '/app/outreach', 'contacted', 'First emails sent during this period')}
          {tile('Replied', t.replied, `/app/inbox?status=all&sent_since=${r.since}`, 'replied', 'Conversations with a reply to those emails')}
          {tile('Interested', t.interested, `/app/inbox?status=all&class=positive&sent_since=${r.since}`, 'interested', 'Conversations whose latest reply shows interest')}
        </div>
        {noneReady && partial && <p className="home-notice" role="status">{partial}. <Link href={readyHref}>View checked leads</Link></p>}
        {t.replied === null && <p className="home-notice" role="status" data-testid="reading-off">Reply counts are unknown. Check your inbox for replies. New Gmail connections allow sending only. <Link href="/app/settings#gmail">Review mailbox settings</Link>.</p>}
        {r.by_signal.length > 0 && <div className="home-signals" data-testid="results-by-signal">
          <h3>Results by signal</h3>
          <div className="home-signals-scroll"><table>
            <thead><tr><th scope="col">Signal</th><th scope="col">Leads</th><th scope="col">Contacted</th><th scope="col">Replied</th><th scope="col">Interested</th></tr></thead>
            <tbody>{r.by_signal.map(s => <tr key={s.signal}>
              <th scope="row">{signalLabel(s.signal)}</th><td data-label="Leads">{s.leads}</td><td data-label="Contacted">{s.contacted}</td>
              <td data-label="Replied">{s.replied ?? 'Unknown'}</td><td data-label="Interested">{s.interested ?? 'Unknown'}</td>
            </tr>)}</tbody>
          </table></div>
          <p className="home-count">{bySignalFootnote(t.leads, r.companies, r.unnamed_leads)}. The lead count includes a company once for each search that found it. Contacted counts sent emails. Replied and Interested count conversations.</p>
        </div>}
        <div className="home-activity">
          {r.latest_leads.length > 0 && <div className="home-column">
            <h3>Latest leads <span className="home-count" data-testid="new-leads">{latestLeadsCount(t.leads, ready)}</span></h3>
            <ul data-testid="latest-leads">
              {r.latest_leads.map(l => <li key={l.id}>
                <Link className="home-entry" href={`/app/leads?job_id=${l.job_id}`}>
                  <span className="home-company">{l.company}</span>{' '}
                  {isReady(l) && <><span className="home-status home-positive">Ready</span>{' '}</>}
                  <ActivityDate event="Added" seconds={l.created_at} />
                </Link>
              </li>)}
            </ul>
          </div>}
          {r.latest_replies.length > 0 && <div className="home-column">
            <h3>Latest replies</h3>
            <ul data-testid="latest-replies">
              {r.latest_replies.map((x, i) => <li key={`${x.thread_id}-${i}`}>
                <Link className="home-entry" href="/app/inbox?status=all">
                  <span className="home-company">{x.company}</span>{' '}
                  <span className={x.classification === 'positive' ? 'home-status home-positive' : 'home-status'}>{REPLY_WORD[x.classification] ?? 'Replied'}</span>{' '}
                  <ActivityDate event="Received" seconds={x.received_at} />
                </Link>
              </li>)}
            </ul>
          </div>}
        </div>
      </>}
      {unfinished.length > 0 && <UnfinishedSearches runs={unfinished} jobs={Array.isArray(jobs) ? jobs : []} />}
    </section>
  )
}
