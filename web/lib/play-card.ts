// The Play card on Home: a short name for a play, its Who / Signal / Pace rows and status, the "searched with" pills,
// and the next actions when a play found nothing useful. Pure and display-only: nothing here runs a scan; an action only
// opens Leads, which links to the home page's search form (GetFoolish/dazl-qa#6).
import type { ResearchCause } from './lead-state.ts'
export interface PlayIcp { summary?: string; who?: string[]; industries?: string[]; where?: string[]; sizes?: string[]; signals?: string[]; exclude?: string[]; window_days?: number }
// #1042: auto = the first play's automatic repeat, which runs every day; interval_s = how often the play runs (every day
// for any play with DAZL_DAILY_RUNS=1, #2591); skipped = a run the free plan's daily cap skipped
export interface PlayWatch { query: string; active: boolean; next_run_at: number | null; paused_reason: string | null; last_job_id?: string | null; auto?: boolean; interval_s?: number; skipped?: { at: number; next_run_at: number | null } | null }

// #1042: Home's line about a run the free plan's daily cap skipped. Taken from the account's live daily plays (only they
// carry a skip) whatever Home's play card shows: the skip happens BECAUSE another search ran that day, and that search
// (usually a different request) is what the card shows then.
export function skipNoticeLine(watches: PlayWatch[] | null, timeZone?: string): string | null {
  const w = watches?.find(x => x.active && x.skipped)
  if (!w?.skipped) return null
  const day = (t: number) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone })
  return `Your daily play "${playName(w.query, null)}" skipped its search due ${day(w.skipped.at)}: the free plan runs 1 search a day and another search had already run that day.${w.skipped.next_run_at ? ` Next search ${day(w.skipped.next_run_at)}.` : ''}`
}

const GENERIC = /^(?:independent|small|smaller|growing|local|b2b|smb|mid-?sized|established|new)\s+/i
const SIGNALS: [RegExp, string][] = [
  [/open|new (?:location|office|clinic|site)|second (?:office|location)|expan/i, 'expanding'],
  [/rais|fund|seed|series [a-z]/i, 'just funded'],
  [/hir/i, 'hiring'],
  [/launch/i, 'launching'],
  [/switch|replac|migrat|new (?:software|system|tool)/i, 'switching tools'],
]
const cap = (s: string) => s ? s[0].toUpperCase() + s.slice(1) : s

// "NYC dental practices expanding": place + who + what is happening, from the reviewed profile; the full request stays
// available beside it. Falls back to the first words of the request.
export function playName(query: string | null, icp: PlayIcp | null): string {
  const q = (query ?? '').replace(/\s+/g, ' ').trim()
  const place = icp?.where?.[0]?.split(',')[0]?.trim() ?? ''
  let who = (icp?.summary ?? '').split(/\s+(?:with|that|who|which|in|of)\s+|[,;:(-]/i)[0].trim()
  while (GENERIC.test(who)) who = who.replace(GENERIC, '')
  if (who.split(' ').length > 4) who = who.split(' ').slice(-3).join(' ')
  // #1722: an industry that already reads plural or collective keeps its own wording; a singular industry is
  // suffixed. General string rule per the no-niche policy (no industry word lists): trailing 's' without a
  // trailing 'ss'. Same rule as the play-suggestions audience copy.
  if (!who) {
    const ind = icp?.industries?.[0]?.trim()
    if (ind) { const l = ind.toLowerCase(); who = l.endsWith('s') && !l.endsWith('ss') ? ind : `${ind} companies` }
    else who = icp?.who?.[0] ?? ''
  }
  const sig = icp?.signals?.[0] ?? q
  const happening = SIGNALS.find(([re]) => re.test(sig))?.[1] ?? ''
  const name = [place, who.toLowerCase(), happening].filter(Boolean).join(' ')
  if (who && name.length <= 48) return cap(name)
  const words = q.split(' ')
  return cap(balanced(words.slice(0, 6).join(' ')) + (words.length > 6 ? '...' : ''))
}
// #1436: a shortened name never ends inside a parenthesis ("Leadly (the AI" reads as a broken label): cut before the
// unclosed one instead.
function balanced(s: string): string {
  let depth = 0, open = -1
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(') { if (depth++ === 0) open = i }
    else if (s[i] === ')' && depth > 0) depth--
  }
  return depth > 0 && open > 0 ? s.slice(0, open).trimEnd() : s
}

// Saved searches derive their identity from the request, never the profile shared by other plays.
export function savedPlayTitle(query: string, full = false): string {
  return full ? query.replace(/\s+/g, ' ').trim() : playName(query, null)
}

export type PlayStatus = 'live' | 'paused' | 'running' | 'done' | 'failed'
// Status chip and the Pace row. A weekly watch on the same request makes the play Live (or Paused); with the watch list
// read and none for it, it ran once. `watches === null` means the list could not be read: the schedule is then unknown,
// never reported as one-off (an active weekly play must not read as "Ran once").
export function playPace(job: { status: string; error: string | null; created_at: number; query: string | null }, watches: PlayWatch[] | null): { status: PlayStatus; label: string; pace: string } {
  const w = watches?.find(x => x.query.trim() === (job.query ?? '').trim()) ?? null
  const day = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  const daily = !!w && (w.auto === true || w.interval_s === 86400)
  const every = daily ? 'every day' : 'weekly', Every = daily ? 'Every day' : 'Weekly'
  const unknown = watches === null
  if (job.status === 'pending' || job.status === 'running' || job.status === 'enriching') return { status: 'running', label: 'Running', pace: w ? `Runs ${every}${w.active ? '' : ' (paused)'}` : unknown ? `Running now; schedule unavailable` : `Running now, started ${day(job.created_at)}` }
  if (unknown) {
    const last = job.status === 'failed' ? (job.error === 'no_candidates' ? 'No results' : job.error === 'cancelled' ? 'Stopped' : 'Failed') : 'Done'
    return { status: job.status === 'failed' && job.error !== 'no_candidates' ? 'failed' : 'done', label: last, pace: `Last run ${day(job.created_at)}; schedule unavailable` }
  }
  if (w && w.active) return { status: 'live', label: 'Live', pace: `Runs ${every}${w.next_run_at ? `, next ${day(w.next_run_at)}` : ''}` }
  if (w) return { status: 'paused', label: 'Paused', pace: `${Every}, paused${w.paused_reason ? ` (${w.paused_reason.replace(/_/g, ' ')})` : ''}` }
  if (job.status === 'failed' && job.error === 'no_candidates') return { status: 'done', label: 'No results', pace: `Ran once, ${day(job.created_at)}` }
  if (job.status === 'failed') return { status: 'failed', label: job.error === 'cancelled' ? 'Stopped' : 'Failed', pace: `Ran once, ${day(job.created_at)}` }
  return { status: 'done', label: 'Ran once', pace: `Ran once, ${day(job.created_at)}` }
}

// Every constraint the play ran with, in a fixed order; the card shows the first few and folds the rest.
export function constraintPills(icp: PlayIcp): { text: string; kind: 'plain' | 'window' | 'skip' }[] {
  return [
    ...(icp.who ?? []).map(t => ({ text: t, kind: 'plain' as const })),
    ...(icp.industries ?? []).map(t => ({ text: t, kind: 'plain' as const })),
    ...(icp.where ?? []).map(t => ({ text: `in ${t}`, kind: 'plain' as const })),
    ...(typeof icp.window_days === 'number' ? [{ text: `past ${icp.window_days} days`, kind: 'window' as const }] : []),
    ...(icp.sizes ?? []).map(t => ({ text: t, kind: 'plain' as const })),
    ...(icp.signals ?? []).map(t => ({ text: t, kind: 'plain' as const })),
    ...(icp.exclude ?? []).map(t => ({ text: `skip ${t}`, kind: 'skip' as const })),
  ]
}
export const PILLS_SHOWN = 6

// Next actions when a play found nothing ready: one, naming what to change.
// `causes` (why the held leads are research only) makes it reason-aware: a wider window is offered only when a dated
// lead was just too old, never for a missing date; undated or customer-mention leads get another signal or source.
export function widenActions(query: string | null, icp: PlayIcp | null, causes?: ResearchCause[]): { label: string; href: string; testid: string }[] {
  // GetFoolish/dazl-qa#6: a search is typed on the home page's form only, so a changed search is a new search there.
  // Leads carries the link to it; what to change is said in the one label.
  const q = (query ?? '').trim(), to = '/app/leads'
  if (!q) return [{ label: 'Start a new search', href: to, testid: 'widen-new' }]
  const days = icp?.window_days
  if ((!causes || causes.includes('older')) && typeof days === 'number' && days < 180) return [{ label: 'New search with a wider window', href: to, testid: 'widen-window' }]
  if (causes?.some(c => c === 'undated' || c === 'unsupported' || c === 'closed')) return [{ label: 'New search with a signal that has dated sources', href: to, testid: 'recover-dated' }]
  if (causes?.includes('customer')) return [{ label: 'New search on another source', href: to, testid: 'recover-source' }]
  return [{ label: icp?.where?.length ? 'New search with another place or signal' : 'New search with a place or signal', href: to, testid: 'widen-edit' }]
}
