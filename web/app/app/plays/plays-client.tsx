'use client'
import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { whenOf, dayOf, playsPageItems, type OncePlay, type PlaysAnswer, type SavedPlay } from '@/lib/saved-plays'
import { playAllowance, playConfirmation, previewWatchTime, readPlayPreview } from '@/lib/play-preview'
import type { PlayRun, PlayRuns } from '@/lib/play-runs'
import type { PlayNew } from '@/lib/play-now'
import { newLabel, playStatusLabel, readSeen, runEnded, runNowMessage, RUN_POLL_MAX, RUN_POLL_MS, writeSeen, type RunNowAnswer } from '@/lib/play-new-view'
import { trialSummary, TRIAL_REFUSAL_COPY, type TrialBlock } from '@/lib/trial-copy'
import { offersPlanInterest, planInterestState, type PlanInterestState } from '@/lib/plan-interest-copy'
import PlanInterestBox from '../plan-interest-box'
import NewSearchLink from '../new-search-link'
import { runNewLabel } from '@/lib/run-new-label'
import { Pill, type Tone } from '../ui/bits'

// Plays: the searches you saved to repeat, with who each looks for, the signal, schedule, last and next run (to the
// minute), status and pause/resume/delete. Results stay in Leads: each play links to its last run there and lists all its
// runs (#351). #1471: reads GET /api/plays, the one list of the workspace's plays that Home shows too (repeating plays and
// searches that ran once); Pause, Resume and Delete are the watch and monitor routes' existing actions.
// #1042: each live play has "Find leads now" (POST /api/plays/[kind]/[id]/run: pulls its next scheduled run forward, on
// the account's own key and monthly scans) and says how many new leads it found since you last checked
// (GET /api/plays/[kind]/[id]/new), with a list of them and "Mark as seen". Nothing here sends anything to anyone.
const TONE: Record<SavedPlay['status']['tone'], Tone> = { live: 'mint', running: 'peach', paused: 'grey', failed: 'pink' }
const store = () => { try { return typeof window === 'undefined' ? null : window.localStorage } catch { return null } }
const keyOf = (p: { kind: string; id: string }) => `${p.kind}-${p.id}`
type Fresh = PlayNew & { checked: boolean }

export default function PlaysClient() {
  const [answer, setAnswer] = useState<PlaysAnswer | null | 'failed'>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [err, setErr] = useState('')
  // #351: a play's runs, read when its "Show runs" is opened (null while loading, 'failed' when the read did not answer).
  const [runs, setRuns] = useState<Record<string, PlayRuns | null | 'failed'>>({})
  // #1042: per play, what it found since this browser last marked it seen; which "What's new" lists are open; and the
  // answer to the last "Find leads now"
  const [fresh, setFresh] = useState<Record<string, Fresh | 'failed'>>({})
  const [openNew, setOpenNew] = useState<Record<string, boolean>>({})
  const [ran, setRan] = useState<Record<string, { ok: boolean; text: string }>>({})
  // #1704: the account's free searches (GET /api/usage, null for an account on its own key), said as Settings and Home say them
  const [trial, setTrial] = useState<TrialBlock | null>(null)
  // GetFoolish/dazl-qa#2: whether a plan can be bought (GET /api/usage billing_available); false until known
  const [billing, setBilling] = useState(false)
  // GetFoolish/dazl-qa#2 (owner decision 2026-12-08): whether this account already asked to be told when plans open, and the
  // address the box names, from the same usage read; null until it answers
  const [planInterest, setPlanInterest] = useState<PlanInterestState | null>(null)
  async function toggleRuns(p: SavedPlay) {
    const k = keyOf(p)
    if (k in runs) { setRuns(r => { const rest = { ...r }; delete rest[k]; return rest }); return }
    setRuns(r => ({ ...r, [k]: null }))
    const j = await fetch(`/api/plays/${p.kind}/${p.id}/runs`).then(r => r.ok ? r.json() : null).catch(() => null)
    // only into a list that is still open and still loading: one hidden meanwhile stays hidden
    setRuns(r => k in r && r[k] === null ? { ...r, [k]: Array.isArray(j?.runs) ? { runs: j.runs as PlayRun[], more: j.more === true } : 'failed' } : r)
  }
  async function loadNew(p: { kind: string; id: string }) {
    const since = readSeen(store(), p.kind, p.id)
    const j = await fetch(`/api/plays/${p.kind}/${p.id}/new?since=${since}`).then(r => r.ok ? r.json() : null).catch(() => null)
    const ok = !!j && typeof j.total === 'number' && Array.isArray(j.items)
    setFresh(f => ({ ...f, [keyOf(p)]: ok ? { ...(j as PlayNew), checked: since > 0 } : 'failed' }))
  }
  // emails (in the answer): whether this host sends the new-leads email after a run, so a play never promises one it cannot send
  const load = () => {
    void fetch('/api/plays').then(r => r.ok ? r.json() : null).catch(() => null).then(j => {
      const ok = !!j && Array.isArray(j.plays) && Array.isArray(j.watches) && Array.isArray(j.monitors)
      setAnswer(ok ? j as PlaysAnswer : 'failed')
      if (!ok) return
      for (const x of (j as PlaysAnswer).watches) void loadNew({ kind: 'watch', id: x.id })
      for (const x of (j as PlaysAnswer).monitors) void loadNew({ kind: 'monitor', id: x.id })
    })
  }
  // #1042: the started runs this page is following (one timer each), stopped when the page goes away
  const polls = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const alive = useRef(true)
  const usageRequest = useRef(0)
  const loadUsage = useCallback(async () => {
    const request = ++usageRequest.current
    const usage = await fetch('/api/usage').then(r => r.ok ? r.json() : null).catch(() => null)
    if (alive.current && request === usageRequest.current && usage) {
      setTrial(usage.has_key ? null : (usage.trial ?? null) as TrialBlock | null)
      setBilling(usage.billing_available === true)
      setPlanInterest(planInterestState(usage))
    }
  }, [])
  const loadOnMount = useRef(load)
  useEffect(() => {
    alive.current = true
    loadOnMount.current()
    void loadUsage()
    const timers = polls.current
    return () => { alive.current = false; for (const t of timers.values()) clearTimeout(t); timers.clear() }
  }, [loadUsage])
  // Follows one started run with the read-only status read until it ends (bounded), then reloads the play and its new
  // leads, so "the new leads show here when this run finishes" holds while the page stays open.
  function follow(jobId: string, tries = 0) {
    if (!alive.current) return
    const prev = polls.current.get(jobId); if (prev) clearTimeout(prev)
    polls.current.set(jobId, setTimeout(async () => {
      polls.current.delete(jobId)
      if (!alive.current) return
      const r = await fetch(`/api/scan/status?job_id=${jobId}&readonly=1`).catch(() => null)
      const j = r ? await r.json().catch(() => null) : null
      if (!alive.current) return
      if (r && runEnded(r.status, j)) {
        load()
        void loadUsage()
        return
      }
      if (tries + 1 < RUN_POLL_MAX) follow(jobId, tries + 1); else load()
    }, RUN_POLL_MS))
  }

  async function act(p: SavedPlay, action: 'pause' | 'resume' | 'delete') {
    if (action === 'delete' && !window.confirm(`Delete "${p.name}"? Its past runs stay in Leads; it stops repeating.`)) return
    let reviewed: number | undefined
    if (action === 'resume') {
      setBusy(p.id); setErr('')
      const preview = await readPlayPreview(p.autoRepeat ? p.id : undefined)
      if (!preview || (p.kind === 'watch' && !p.intervalSeconds)) {
        setErr('Could not check the next run or search allowance. Try again.')
        setBusy(null)
        return
      }
      const { now, usage } = preview
      if (p.kind === 'watch' && p.intervalSeconds) reviewed = previewWatchTime(now, p.intervalSeconds)
      const at = reviewed ?? p.scheduledAt
      const next = at == null ? 'Time not recorded' : at <= now ? 'Due on the next scheduled check' : whenOf(at)
      const allowance = playAllowance(usage, p.intervalSeconds === 86400)
      if (!window.confirm(playConfirmation(p.sentence, next, allowance, 'Resume'))) { setBusy(null); return }
    }
    setBusy(p.id); setErr('')
    const json = { 'content-type': 'application/json' }
    const r = await (p.kind === 'watch'
      ? fetch('/api/watch', { method: 'POST', headers: json, body: JSON.stringify({ action, id: p.id, next_run_at: reviewed }) })
      : action === 'delete' ? fetch(`/api/monitors/${p.id}`, { method: 'DELETE' })
      : fetch(`/api/monitors/${p.id}`, { method: 'PATCH', headers: json, body: JSON.stringify({ enabled: action === 'resume' }) })).catch(() => null)
    const j = r ? await r.json().catch(() => null) : null
    if (!r?.ok || j?.error) setErr(j?.error || 'Could not update that play. Try again.')
    setBusy(null); load()
  }

  // #1042: one request; the answer is one sentence under the play (lib/play-new-view.ts runNowMessage), never a raw code
  async function runNow(p: SavedPlay) {
    const k = keyOf(p)
    setBusy(p.id); setRan(r => { const rest = { ...r }; delete rest[k]; return rest })
    const r = await fetch(`/api/plays/${p.kind}/${p.id}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null)
    const j = r ? await r.json().catch(() => null) as RunNowAnswer : null
    setRan(x => ({ ...x, [k]: runNowMessage(r?.status ?? 0, j, undefined, billing) }))
    setBusy(null)
    if (r?.status === 202 && j && 'job_id' in j && /^[0-9a-f]{24}$/.test(j.job_id)) {
      // the route already dispatched the scan; follow it so the page shows its new leads when it ends
      follow(j.job_id)
      load()
      void loadUsage()
    }
  }

  function markSeen(p: SavedPlay) {
    const f = fresh[keyOf(p)]
    // seen_through: the newest time EVERY listed item is covered up to (lib/play-now.ts); null when nothing can be marked
    if (!f || f === 'failed' || f.seen_through === null) return
    writeSeen(store(), p.kind, p.id, f.seen_through)
    setOpenNew(o => ({ ...o, [keyOf(p)]: false }))
    void loadNew(p)
  }

  const listed = answer === null || answer === 'failed' ? null : answer
  const items = listed ? playsPageItems(listed) : null
  // Daily repeats are no longer started for new accounts (#1571); a few older ones still run, and only their owners read about them.
  const hasDaily = !!listed?.watches.some(w => w.auto)
  // #2591: with DAZL_DAILY_RUNS=1 a play saved by hand repeats every day too, under the same free-plan cap
  const savedDaily = !!listed?.watches.some(w => !w.auto && w.interval_s === 86400)
  return (
    <div className="p-4 sm:p-8 max-w-5xl">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-6">
        <div className="min-w-0">
          <h1 className="text-3xl font-bold tracking-tight">Plays</h1>
          <p className="text-[var(--ink-2)] text-sm mt-1" data-testid="plays-intro">Your searches: the ones that run again on their schedule and keep finding new leads, and the ones you ran once. Nothing is sent to anyone without your OK. Every run&apos;s leads are in <Link className="underline" href="/app/leads?latest=1">Leads</Link>.</p>
        </div>
        <NewSearchLink className="btn-primary btn-sm shrink-0" testid="new-play" />
      </div>
      {trial && <p className="text-sm mb-4 text-[var(--ink-2)]" data-testid="plays-trial">{trialSummary(trial, billing).text}</p>}
      <div className="mb-4 empty:hidden"><PlanInterestBox show={!!trial && offersPlanInterest(trialSummary(trial, billing).text, billing)} state={planInterest} reason={trial?.blocked} onChange={setPlanInterest} /></div>
      {err && <p className="text-sm mb-4 text-[#a3173f]" role="alert" data-testid="plays-error">{err}</p>}
      {/* A list that did not load is never shown as "no plays". */}
      {answer === 'failed' ? <p className="text-sm mb-4" role="alert" data-testid="plays-unavailable">Could not load your plays. Refresh to retry.</p>
        : items === null ? <p className="text-sm text-[var(--ink-2)]">Loading your plays...</p>
        : items.length === 0 ? (
          <div className="card p-6 text-sm" data-testid="plays-empty">
            <p className="font-semibold">No plays yet</p>
            <p className="text-[var(--ink-2)] mt-1">Run your first search from the dazl home page. It runs once. To search again, start it again from Leads.</p>
            <NewSearchLink className="btn-ghost btn-sm mt-3 inline-flex" testid="start-play" />
          </div>
        ) : (
          <div className="grid gap-3">
            {items.map(item => {
              if (item.once) return <OnceCard key={item.key} p={item.once} />
              const p = item.saved
              const k = keyOf(p), f = fresh[k], nf = f && f !== 'failed' ? f : null, answer = ran[k], hasNew = !!nf && nf.total > 0
              return (
                <article key={k} className="card p-4 sm:p-5 min-w-0" data-testid="saved-play" data-kind={p.kind} data-active={p.active ? 'true' : 'false'}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    {/* The title keeps at least 15rem; a long status wraps below it on a phone. */}
                    <div className="min-w-0 flex-1 basis-60">
                      <h2 className="font-bold text-lg leading-tight break-words" data-testid="play-name">{p.name}</h2>
                      <p className="text-sm text-[var(--ink-2)] mt-0.5 break-words" data-testid="play-sentence">{p.sentence}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {nf && hasNew && <Pill tone="mint" testid="play-new-count">{newLabel(nf.total, nf.checked)}</Pill>}
                      <Pill tone={TONE[p.status.tone]} testid="play-status">{playStatusLabel(p, listed)}</Pill>
                    </div>
                  </div>
                  <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-x-4 gap-y-2 mt-4 text-sm">
                    {([['Audience', p.audience ?? 'From the sentence above', 'audience'], ['Signal', p.signal ?? 'From the sentence above', 'signal'], ['Schedule', p.schedule, 'schedule'], ['Last run', p.lastRun, 'last-run'], ['Next run', p.nextRun, 'next-run']] as const).map(([label, v, id]) => (
                      <div key={label} className="min-w-0" data-testid={`play-${id}`}><dt className="text-[10px] uppercase tracking-wide text-[var(--ink-3)]">{label}</dt><dd className="break-words">{v}</dd></div>
                    ))}
                  </dl>
                  {p.note && <p className="text-xs text-[var(--ink-2)] mt-3" data-testid="play-note">{p.note}</p>}
                  <div className="flex flex-wrap gap-2 mt-4">
                    {/* a paused play never runs: Resume first (the route refuses it too) */}
                    {p.active && <button type="button" className="btn-primary btn-sm" disabled={busy === p.id} onClick={() => void runNow(p)} data-testid="play-run-now">{busy === p.id ? 'Starting...' : 'Find leads now'}</button>}
                    {hasNew && <button type="button" className="btn-ghost btn-sm" onClick={() => setOpenNew(o => ({ ...o, [k]: !o[k] }))} aria-expanded={!!openNew[k]} data-testid="play-new-toggle">{openNew[k] ? "Hide what's new" : "What's new"}</button>}
                    {p.lastHref && <Link href={p.lastHref} className="btn-ghost btn-sm" data-testid="play-results">See the last run&apos;s leads</Link>}
                    <button type="button" className="btn-ghost btn-sm" onClick={() => void toggleRuns(p)} aria-expanded={k in runs} data-testid="play-runs-toggle">{k in runs ? 'Hide runs' : 'Show runs'}</button>
                    <button type="button" className="btn-ghost btn-sm" disabled={busy === p.id} onClick={() => void act(p, p.active ? 'pause' : 'resume')} data-testid="play-toggle">{p.active ? 'Pause' : 'Resume'}</button>
                    <button type="button" className="btn-ghost btn-sm" disabled={busy === p.id} onClick={() => void act(p, 'delete')} data-testid="play-delete">Delete</button>
                  </div>
                  {answer && <p className={`text-sm mt-3 ${answer.ok ? '' : 'text-[#a3173f]'}`} role={answer.ok ? 'status' : 'alert'} data-testid="play-run-now-result">{answer.text}{!answer.ok && answer.text.includes('Settings') && <> <Link className="underline" href="/app/settings">Open Settings</Link></>}</p>}
                  {answer && <PlanInterestBox show={offersPlanInterest(answer.text, billing)} state={planInterest} reason={answer.text.includes(TRIAL_REFUSAL_COPY.domain_used.text) ? 'domain_used' : 'trial_used'} onChange={setPlanInterest} />}
                  {f === 'failed' && <p className="text-xs text-[var(--ink-3)] mt-3" data-testid="play-new-failed">Could not check this play for new leads. Refresh to retry.</p>}
                  {nf && nf.total === 0 && <p className="text-xs text-[var(--ink-3)] mt-3" data-testid="play-new-none">{newLabel(0, nf.checked)}</p>}
                  {openNew[k] && nf && <NewList data={nf} kind={p.kind} onSeen={() => markSeen(p)} />}
                  {k in runs && <PlayRunList runs={runs[k]} active={p.active} kind={p.kind} />}
                </article>
              )
            })}
          </div>
        )}
      <p className="text-xs text-[var(--ink-3)] mt-6">Each run, scheduled or started with Find leads now, is a real scan. {hasDaily && <>Your first play&apos;s daily repeat can use your free searches while you have some left. On the free plan that repeat runs at most 1 search a day (skipped on a day another search already ran), and its runs on your free searches are held to $0.30. </>}{savedDaily && <>On the free plan your daily plays share 1 search a day: a play skipped because another search already ran that day moves to 00:00 UTC the next day, and plays skipped together take turns. </>}Find leads now moves the next scheduled run earlier; it does not add one. A search you ran once is listed here too, with its leads in <Link className="underline" href="/app/leads?latest=1">Leads</Link>; each search&apos;s funnel is in <Link className="underline" href="/app/campaigns">Campaigns</Link>.</p>
    </div>
  )
}

// #1471: a play that ran once (no weekly repeat, no monitor): its search, when it ran and how it ended, its leads and its
// campaign page. It has no schedule, so no Pause, Resume or Find leads now.
function OnceCard({ p }: { p: OncePlay }) {
  return (
    <article className="card p-4 sm:p-5 min-w-0" data-testid="saved-play" data-kind="once" data-active="false">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-60">
          <h2 className="font-bold text-lg leading-tight break-words" data-testid="play-name">{p.name}</h2>
          <p className="text-sm text-[var(--ink-2)] mt-0.5 break-words" data-testid="play-sentence">{p.sentence}</p>
        </div>
        <Pill tone={TONE[p.status.tone]} testid="play-status">{p.status.label}</Pill>
      </div>
      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-2 mt-4 text-sm">
        <div className="min-w-0" data-testid="play-schedule"><dt className="text-[10px] uppercase tracking-wide text-[var(--ink-3)]">Schedule</dt><dd>{p.schedule}</dd></div>
        <div className="min-w-0" data-testid="play-last-run"><dt className="text-[10px] uppercase tracking-wide text-[var(--ink-3)]">Last run</dt><dd className="break-words">{p.lastRun}</dd></div>
      </dl>
      <div className="flex flex-wrap gap-2 mt-4">
        <Link href={p.lastHref} className="btn-ghost btn-sm" data-testid="play-results">See its leads</Link>
        <Link href={p.campaignHref} className="btn-ghost btn-sm" data-testid="play-campaign">Open campaign</Link>
      </div>
    </article>
  )
}

// #1042: what a play found since it was last marked seen, newest run first; each opens that run's leads in Leads (where
// a weekly play's new leads carry a "new" tag).
function NewList({ data, kind, onSeen }: { data: Fresh; kind: 'watch' | 'monitor'; onSeen: () => void }) {
  return (
    <div className="mt-3 border-t border-[var(--line)] pt-3" data-testid="play-new-list">
      <ol className="divide-y divide-[var(--line)] text-sm">
        {data.items.map((it, i) => (
          <li key={`${it.job_id}-${i}`} className="flex flex-wrap items-center justify-between gap-2 py-2 min-w-0" data-testid="play-new-item">
            <span className="min-w-0 break-words"><Pill tone="mint">new</Pill> <b>{it.company || 'Unnamed company'}</b>{it.what ? ` · ${it.what}` : ''} <span className="text-[var(--ink-3)]">· {dayOf(it.at)}</span></span>
            <Link href={`/app/leads?job_id=${it.job_id}`} className="underline underline-offset-2 shrink-0" data-testid="play-new-link">Open in Leads</Link>
          </li>
        ))}
      </ol>
      {data.truncated && <p className="text-xs text-[var(--ink-3)] mt-2" data-testid="play-new-more">{data.seen_through !== null
        ? `Showing the first ${data.items.length} of ${data.total}${kind === 'monitor' ? ' alerts' : ''}. Mark these as seen to see the rest.`
        : `There are ${data.total}${kind === 'monitor' ? ' alerts' : ' new leads'} from one run. Open it in Leads to see them all.`}</p>}
      {data.seen_through !== null && <button type="button" className="btn-ghost btn-sm mt-2" onClick={onSeen} data-testid="play-new-seen">{data.truncated ? 'Mark these as seen' : 'Mark as seen'}</button>}
    </div>
  )
}

// #351: a play's latest runs, newest first; each opens that run's own leads. Says when older runs exist.
const RUN_STATUS: Record<string, string> = { done: 'Finished', failed: 'Failed', pending: 'Queued', running: 'Running', enriching: 'Finishing' }
function PlayRunList({ runs: r, active, kind }: { runs: PlayRuns | null | 'failed'; active: boolean; kind: 'watch' | 'monitor' }) {
  if (r === null) return <p className="text-sm text-[var(--ink-2)] mt-3">Loading runs...</p>
  if (r === 'failed') return <p className="text-sm mt-3" role="alert" data-testid="play-runs-failed">Could not load this play&apos;s runs. Try again.</p>
  if (r.runs.length === 0) return <p className="text-sm text-[var(--ink-2)] mt-3" data-testid="play-runs-empty">{active ? 'No runs yet. The first runs on its next scheduled date.' : 'No runs yet. It is paused: resume it to run.'}</p>
  return (
    <>
      <ol className="mt-3 divide-y divide-[var(--line)] border-t border-[var(--line)] text-sm" data-testid="play-runs">
        {r.runs.map(run => (
          <li key={run.job_id} className="flex flex-wrap items-center justify-between gap-2 py-2 min-w-0" data-testid="play-run">
            <span className="min-w-0">{dayOf(run.at)} · {RUN_STATUS[run.status] ?? run.status} · {run.leads} lead{run.leads === 1 ? '' : 's'}{run.new_leads !== null ? `, ${runNewLabel(kind, run.new_leads)}` : ''}</span>
            <Link href={`/app/leads?job_id=${run.job_id}`} className="underline underline-offset-2 shrink-0" data-testid="play-run-link">Open these leads</Link>
          </li>
        ))}
      </ol>
      {r.more && <p className="text-xs text-[var(--ink-3)] mt-2" data-testid="play-runs-more">Showing the latest {r.runs.length} runs.</p>}
    </>
  )
}
