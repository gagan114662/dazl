import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { MAX_QUERY } from './icp.ts'

// The user's own recency window ("in the past 90 days"). Issue #198: the window was dropped when the request became a
// profile, so nothing enforced it and an April opening came back as a top lead in late October. It is read from the
// request text deterministically (not left to the model), kept on the profile, shown to the user, used in the
// prompts, and enforced on every lead whose event date is known.
// Phrasings: "past/last/previous N days|weeks|months", "within (the last) N ...", "this week|month", and the same
// shapes in pt, es, fr, de, it. These are words for time, not for any business or place.
const UNIT_DAYS: Record<string, number> = {
  day: 1, days: 1, dia: 1, dias: 1, día: 1, días: 1, jour: 1, jours: 1, tag: 1, tage: 1, tagen: 1, giorno: 1, giorni: 1,
  week: 7, weeks: 7, semana: 7, semanas: 7, semaine: 7, semaines: 7, woche: 7, wochen: 7, settimana: 7, settimane: 7,
  month: 30, months: 30, mes: 30, meses: 30, mois: 30, monat: 30, monate: 30, monaten: 30, mese: 30, mesi: 30,
}
const BEFORE = '(?:past|last|previous|within(?:\\s+the)?(?:\\s+(?:past|last))?|últimos|últimas|ultimos|ultimas|derniers|dernières|letzten|vergangenen|ultimi|ultime)'
const AFTER_FR = '(?:derniers|dernières)'
const N_UNIT = new RegExp(`${BEFORE}\\s+(\\d{1,3})\\s+([\\p{L}]+)`, 'iu')
const N_UNIT_FR = new RegExp(`(\\d{1,3})\\s+${AFTER_FR}\\s+([\\p{L}]+)`, 'iu')
const THIS = /\b(?:this|the past|the last)\s+(week|month)\b/i

export const MAX_WINDOW_DAYS = 365
// The phrase the window is read from: where it starts, its words, its number and the days in one of its units. The one
// reader for parseWindowDays and widenRequest, so a widened request is read back from the phrase it changed.
type WindowPhrase = { at: number; words: string; count: number; unit: number; unitWord: string; relative: boolean }
function windowPhrase(text: string): WindowPhrase | null {
  for (const re of [N_UNIT, N_UNIT_FR]) {
    const m = re.exec(text)
    const unit = m ? UNIT_DAYS[m[2].toLowerCase()] : undefined
    if (m && unit) return { at: m.index, words: m[0], count: Number(m[1]), unit, unitWord: m[2], relative: false }
  }
  const t = THIS.exec(text)
  if (t) return { at: t.index, words: t[0], count: 1, unit: t[1].toLowerCase() === 'week' ? 7 : 30, unitWord: t[1], relative: true }
  return null
}
export function parseWindowDays(text: string): number | null {
  const p = windowPhrase(text)
  return p ? Math.max(1, Math.min(MAX_WINDOW_DAYS, p.count * p.unit)) : null
}

// The request for a new search over twice the window, at most a year: owner direction #204, the user widens their own
// window in a search they start themselves; nothing is relaxed quietly. A search reads its window from the request text
// (parseWindowDays; the search form sends no profile), so the wider window is written into the request: the stated
// phrase keeps its words and language and only its number changes ("this month" becomes "the past 2 months"); a request
// stating none gets a sentence added. days is the window the new search will read. null when no wider window can be
// written, or the result would not fit the search form.
export function widenRequest(request: string, windowDays: number): { request: string; days: number } | null {
  const text = request.trim()
  const goal = Math.min(MAX_WINDOW_DAYS, windowDays * 2)
  if (!text || goal <= windowDays) return null
  const p = windowPhrase(text)
  let next: string
  if (!p) next = `${text}${/[.!?]$/.test(text) ? '' : '.'} Only signals from the last ${goal} days.`
  else {
    const count = Math.floor(goal / p.unit)
    const english = /^(?:day|week|month)$/i.test(p.unitWord)
    const unitWord = english && count > 1 ? `${p.unitWord.toLowerCase()}s` : p.unitWord
    const words = p.relative
      ? `${/^this/i.test(p.words) && !/\bin\s+$/i.test(text.slice(0, p.at)) ? 'in ' : ''}the past ${count} ${unitWord}`
      : p.words.replace(/\d+/, String(count)).slice(0, -p.unitWord.length) + unitWord
    next = text.slice(0, p.at) + words + text.slice(p.at + p.words.length)
  }
  const days = parseWindowDays(next)
  return days !== null && days > windowDays && next.length <= MAX_QUERY ? { request: next, days } : null
}

// Date-only, inclusive: the window covers the cutoff day itself, the same day recencyAnchor tells the model
// ("on or after <cutoff>"). Comparing whole calendar days avoids the noon-vs-midnight mismatch Instinct found (#198).
export const windowCutoff = (windowDays: number, now: Date = new Date()): string => new Date(now.getTime() - windowDays * 86_400_000).toISOString().slice(0, 10)

// A real calendar date in YYYY-MM-DD form (2026-02-30 is not).
const validDate = (d: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false
  const t = Date.parse(`${d}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d
}

// Where one event date sits against the window. Only "inside" is actionable for outreach; every other state is
// research only. No window: everything is "inside" (the default 12-month freshness has its own checks).
export type WindowStatus = 'inside' | 'stale' | 'undated' | 'invalid' | 'future'
// The scan's freshness window at read time: the request text wins, else the saved ICP window (#498: shared by the
// leads route and the CSV export so both rule the SAME lead the same way).
type JobWindow = { query?: string | null; icp?: string | null; run_budget?: string | null }

// null here means this is not a company-first job. For a marked job, null
// days means the saved constraint could not be recovered, NOT "unlimited".
export function companyFirstJobWindow(job: JobWindow): { days: number | null } | null {
  if (!hasCompanyFirstBudget(job.run_budget)) return null
  const requested = parseWindowDays(job.query ?? '')
  let stored: unknown = null
  if (job.icp) {
    try {
      const profile: unknown = JSON.parse(job.icp)
      if (profile !== null && (typeof profile !== 'object' || Array.isArray(profile))) return { days: null }
      stored = (profile as { window_days?: unknown } | null)?.window_days
    } catch { return { days: null } }
  }
  if (typeof stored === 'number' && Number.isInteger(stored) && stored >= 1 && stored <= MAX_WINDOW_DAYS) {
    return { days: Math.min(45, requested ?? 45, stored) }
  }
  if (stored != null && requested === null) return { days: null }
  return { days: Math.min(45, requested ?? 45) }
}

export function jobWindowDays(job: JobWindow): number | null {
  const companyFirst = companyFirstJobWindow(job)
  if (companyFirst) return companyFirst.days
  let icpWindow: number | null = null
  try { const j = job.icp ? JSON.parse(job.icp) as { window_days?: unknown } : null; icpWindow = typeof j?.window_days === 'number' ? j.window_days : null } catch { icpWindow = null }
  return parseWindowDays(job.query ?? '') ?? icpWindow
}

export function windowStatus(eventDate: string | null | undefined, windowDays: number | null | undefined, now: Date = new Date()): WindowStatus {
  if (!windowDays) return 'inside'
  if (!eventDate) return 'undated'
  if (!validDate(eventDate)) return 'invalid'
  if (eventDate > now.toISOString().slice(0, 10)) return 'future'
  return eventDate < windowCutoff(windowDays, now) ? 'stale' : 'inside'
}

// With an explicit window, ONLY a lead whose event date is valid and inside it is actionable. Stale, undated, invalid
// and future dates all leave the scored lane for the review lane with their own reason, so the verified / qualified
// counts never include a lead the hard window gate (outreach/currentness.ts) would hold. Uses windowStatus, the same
// rule as that gate. Nothing is dropped: every moved lead is still stored and counted under needs_review.
export const WINDOW_REVIEW_REASON: Record<Exclude<WindowStatus, 'inside'>, string> = {
  stale: 'outside_window', undated: 'outside_window_undated', invalid: 'event_date_bad_date', future: 'event_date_future_date',
}
export function splitByWindow<T extends { event_date?: string | null }>(leads: T[], windowDays: number | null | undefined, now: Date = new Date()): { inside: T[]; outside: T[]; outsideReasons: string[] } {
  if (!windowDays) return { inside: leads, outside: [], outsideReasons: [] }
  const inside: T[] = []; const outside: T[] = []; const outsideReasons: string[] = []
  for (const l of leads) {
    const st = windowStatus(l.event_date, windowDays, now)
    if (st === 'inside') inside.push(l); else { outside.push(l); outsideReasons.push(WINDOW_REVIEW_REASON[st]) }
  }
  return { inside, outside, outsideReasons }
}
