import { savedPlayTitle, type PlayIcp } from './play-card.ts'

// The Plays page: the account's saved, repeating searches (weekly watches, lib/watch.ts, and scheduled monitors,
// lib/monitors.ts) as one list, each with who it looks for, the signal, its schedule, last and next run and status.
// Pure and display-only: it reads the two existing list routes' rows; pausing, resuming and deleting stay on their
// routes, and nothing here runs a scan. A run's leads are results and live in Leads; a play links to its last run there.

// #1042: interval_s is the watch's cadence (a day for the first play's repeat, a week otherwise, lib/play-cadence.ts);
// skipped is a run the free plan's daily cap skipped, until the play runs again
export interface WatchSkip { at: number; reason: string; next_run_at: number | null }
export interface WatchRow { id: string; query: string; icp: unknown; active: boolean; next_run_at: number | null; last_run_at: number | null; paused_reason: string | null; last_job_id: string | null; last_status: string | null; new_leads: number; auto?: boolean; interval_s?: number; skipped?: WatchSkip | null }
export interface MonitorRow { id: string; query: string; icp?: string | null; interval_hours: number; enabled: number | boolean; paused_reason: string | null; last_run_at: number | null; next_run_at: number | null; last_new_count: number | null; run_count: number; last_job_id?: string | null }

export type PlayTone = 'live' | 'running' | 'paused' | 'failed'
export interface SavedPlay {
  id: string; kind: 'watch' | 'monitor'; name: string; sentence: string
  audience: string | null; signal: string | null; schedule: string
  lastRun: string; lastHref: string | null; nextRun: string
  intervalSeconds?: number; scheduledAt?: number | null; autoRepeat?: boolean
  status: { tone: PlayTone; label: string }; active: boolean
  note: string | null
}

// the reasons the scheduler pauses a play with (lib/watch.ts runDueWatches, lib/monitors.ts runDueMonitors)
const PAUSED: Record<string, string> = {
  // GetFoolish/dazl-qa#2: the scheduler still pauses a play it has nothing to run on (lib/watch.ts, lib/monitors.ts), but no
  // AI key can be saved any more (#1703), so the label names no key and asks for none.
  no_key: "Paused: it can't run for this workspace right now", no_api_key: "Paused: it can't run for this workspace right now",
  quota: "Paused: this month's scans are used up", quota_exceeded: "Paused: this month's scans are used up",
  trial_used: 'Paused: your free searches are used up',
}
function pauseLabel(reason: string | null, trialExempt: boolean): string {
  return reason && !(trialExempt && reason === 'trial_used') ? PAUSED[reason] ?? 'Paused' : 'Paused'
}
// #1042: one line under a play about how it repeats and the email after each run
export const AUTO_NOTE = 'dazl set your first play to search again every day. Pause it any time.'
export const MAIL_NOTE = 'After each run that finds new leads you get an email listing them. Pausing the play stops the runs and the emails.'
// #1042: the run the free plan's daily cap skipped, said once in words (Plays and Home)
export function skipLine(s: WatchSkip, timeZone?: string): string {
  return `The search due ${dayOf(s.at, timeZone)} was skipped: the free plan runs 1 search a day and another search had already run that day.${s.next_run_at ? ` Next search ${whenOf(s.next_run_at, timeZone)}.` : ''}`
}
export const noteOf = (auto: boolean, emails: boolean, skip: string | null = null): string | null => [skip ?? '', auto ? AUTO_NOTE : '', emails ? MAIL_NOTE : ''].filter(Boolean).join(' ') || null

const asIcp = (v: unknown): PlayIcp | null => {
  if (typeof v === 'string') { try { return asIcp(JSON.parse(v)) } catch { return null } }
  return v && typeof v === 'object' ? v as PlayIcp : null
}
const list = (a: unknown) => Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []

// Who: the reviewed profile's summary (or its buyer roles), and where. Null when the play has no profile saved.
export function audienceOf(icp: PlayIcp | null): string | null {
  if (!icp) return null
  const who = (typeof icp.summary === 'string' && icp.summary.trim()) || list(icp.who).join(', ') || list(icp.industries).join(', ')
  const where = list(icp.where).join(', ')
  return [who, where && !who.includes(where) ? where : ''].filter(Boolean).join(' · ') || null
}
export const signalOf = (icp: PlayIcp | null): string | null => list(icp?.signals).join(', ') || null

export function scheduleOf(hours: number): string {
  if (hours % 168 === 0) return hours === 168 ? 'Weekly' : `Every ${hours / 168} weeks`
  if (hours % 24 === 0) return hours === 24 ? 'Daily' : `Every ${hours / 24} days`
  return `Every ${hours} hours`
}

// Dates are instants (unix seconds): shown in the viewer's own time zone unless one is given (tests).
export function dayOf(t: number, timeZone?: string): string {
  return new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone })
}
// #1042: when a play last ran and runs next, to the minute ("2 Nov 2026, 15:00"), so "runs every day" is checkable.
export function whenOf(t: number, timeZone?: string): string {
  return new Date(t * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone })
}

// `now` (unix seconds) only decides whether a live play's next run is already due: the scheduler runs it on its next
// check, so the page says so rather than showing a time in the past.
export function savedPlays(watches: WatchRow[] | null, monitors: MonitorRow[] | null, timeZone?: string, now = Math.floor(Date.now() / 1000), emails = false, trialExempt = false): SavedPlay[] {
  const when = (t: number) => whenOf(t, timeZone)
  const next = (t: number) => t <= now ? 'Due now: runs on the next scheduled check' : whenOf(t, timeZone)
  const out: SavedPlay[] = []
  for (const w of watches ?? []) {
    const icp = asIcp(w.icp)
    const running = w.last_status === 'pending' || w.last_status === 'running' || w.last_status === 'enriching'
    const status: SavedPlay['status'] = !w.active ? { tone: 'paused', label: pauseLabel(w.paused_reason, trialExempt) }
      : running ? { tone: 'running', label: 'Running now' }
      : w.last_status === 'failed' ? { tone: 'failed', label: 'Live, last run failed' }
      : { tone: 'live', label: 'Live' }
    const intervalSeconds = w.interval_s ?? (w.auto ? 86400 : 604800)
    out.push({
      intervalSeconds, autoRepeat: w.auto === true,
      id: w.id, kind: 'watch', name: savedPlayTitle(w.query), sentence: w.query,
      audience: audienceOf(icp), signal: signalOf(icp), schedule: scheduleOf(intervalSeconds / 3600),
      lastRun: w.last_run_at ? `${when(w.last_run_at)}${w.last_status === 'done' ? `, ${w.new_leads} new` : ''}` : 'Not run yet',
      lastHref: w.last_job_id ? `/app/leads?job_id=${w.last_job_id}` : null,
      nextRun: w.active && w.next_run_at ? next(w.next_run_at) : 'Paused: resume to schedule it',
      status, active: w.active, note: noteOf(w.auto === true, emails, w.active && w.skipped ? skipLine(w.skipped, timeZone) : null),
    })
  }
  for (const m of monitors ?? []) {
    const icp = asIcp(m.icp ?? null), on = m.enabled === true || m.enabled === 1
    out.push({
      scheduledAt: m.next_run_at === null ? null : Number(m.next_run_at),
      id: m.id, kind: 'monitor', name: savedPlayTitle(m.query), sentence: m.query,
      audience: audienceOf(icp), signal: signalOf(icp), schedule: scheduleOf(m.interval_hours),
      lastRun: m.last_run_at ? `${when(m.last_run_at)}${m.last_new_count != null ? `, ${m.last_new_count} new` : ''}` : 'Not run yet',
      lastHref: m.last_job_id ? `/app/leads?job_id=${m.last_job_id}` : null,
      nextRun: on && m.next_run_at ? next(m.next_run_at) : 'Paused: resume to schedule it',
      status: on ? { tone: 'live', label: 'Live' } : { tone: 'paused', label: pauseLabel(m.paused_reason, trialExempt) },
      active: on, note: null,
    })
  }
  // Short titles come from each play's own search. If two distinct requests share the first
  // words, show the full requests rather than borrowing titles from either saved profile.
  const full = (p: SavedPlay) => savedPlayTitle(p.sentence, true)
  const colliding = out.filter(p => out.some(o => o.name === p.name && full(o) !== full(p)))
  for (const p of colliding) p.name = full(p)
  return out
}

// #1471: the Plays page's list, in the order and with exactly the plays of GET /api/plays (lib/workspace-plays.ts), the
// same list Home shows. A repeating play shows its watch or monitor row (savedPlays above); a play that ran once shows
// its search, when it ran and its leads. A repeating play whose row is missing from the answer is still listed, by its
// sentence, so the two pages never disagree on what exists.
export interface ListedPlay { key: string; kind: 'watch' | 'monitor' | 'once'; id: string; query: string; runs: string[]; last_job_id: string | null; last_run_at: number | null; last_status: string | null }
export interface PlaysAnswer { plays: ListedPlay[]; watches: WatchRow[]; monitors: MonitorRow[]; emails?: boolean; trial_exempt?: boolean }
export interface OncePlay { id: string; name: string; sentence: string; schedule: string; lastRun: string; lastHref: string; campaignHref: string; status: { tone: PlayTone; label: string } }
export type PlaysPageItem = { key: string; saved: SavedPlay; once?: undefined } | { key: string; once: OncePlay; saved?: undefined }
const ONCE_STATUS: Record<string, { tone: PlayTone; label: string }> = {
  pending: { tone: 'running', label: 'Running now' }, running: { tone: 'running', label: 'Running now' }, enriching: { tone: 'running', label: 'Running now' },
  failed: { tone: 'failed', label: 'Ran once, did not finish' },
}
export function playsPageItems(a: PlaysAnswer, timeZone?: string, now = Math.floor(Date.now() / 1000)): PlaysPageItem[] {
  const saved = new Map(savedPlays(a.watches, a.monitors, timeZone, now, a.emails === true, a.trial_exempt === true).map(p => [`${p.kind}-${p.id}`, p]))
  const items: PlaysPageItem[] = a.plays.map(p => {
    const s = p.kind === 'once' ? undefined : saved.get(p.key)
    if (s) return { key: p.key, saved: s }
    const job = p.last_job_id
    return { key: p.key, once: {
      id: p.id, name: savedPlayTitle(p.query), sentence: p.query,
      schedule: p.kind === 'once' ? 'Ran once, does not repeat' : 'Repeats: details could not be read',
      lastRun: p.last_run_at ? whenOf(p.last_run_at, timeZone) : 'Not run yet',
      lastHref: job ? `/app/leads?job_id=${job}` : '/app/leads', campaignHref: job ? `/app/campaigns/${job}` : '/app/campaigns',
      status: p.kind === 'once' ? ONCE_STATUS[p.last_status ?? ''] ?? { tone: 'live', label: 'Ran once' } : { tone: 'paused', label: 'Details unavailable' },
    } }
  })
  // two different requests with the same short title show their full requests (as savedPlays does among its own)
  const nameOf = (i: PlaysPageItem) => i.saved ? i.saved.name : i.once!.name
  const fullOf = (i: PlaysPageItem) => savedPlayTitle(i.saved ? i.saved.sentence : i.once!.sentence, true)
  const clash = items.filter(i => items.some(o => nameOf(o) === nameOf(i) && fullOf(o) !== fullOf(i)))
  for (const i of clash) { if (i.saved) i.saved.name = fullOf(i); else i.once!.name = fullOf(i) }
  return items
}
