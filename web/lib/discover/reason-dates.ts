// GetFoolish/dazl-qa#16: two rules about the date of a lead's reason, ported from dazl's other engine. Pure: no reads, no clock of its
// own, no model. The proof check (lib/discover/check.ts) applies them to the text it already read.
//   reason age    how old the reason is, in whole days. Over the limit (one setting, DAZL_REASON_MAX_AGE_DAYS, 365 by default) it is
//                 history, not a reason to act now; dated more than a day ahead it is a wrong date. Either way the reason is stale.
//   date rivals   two or more OTHER dates within 200 characters of the quote mean the page is a listing (a news index, a blog roll, a
//                 directory), where the date nearest the quote may be a neighbouring item's. The date is then not certain.
import { MON, dateMentions, monthNo } from '../scan/date-in-text.ts'

export const REASON_MAX_AGE_DAYS_DEFAULT = 365
// How recent a public item about an organisation must be to stand as its dated reason to contact it now (docs/SPEC.md: a dated
// reason under 90 days old). One setting, DAZL_DATED_REASON_DAYS; it is never wider than the reason-age limit above.
export const DATED_REASON_WINDOW_DAYS_DEFAULT = 90
const REASON_FUTURE_SLACK_DAYS = 1
export const DATE_RIVAL_WINDOW = 200
const DAY_MS = 86_400_000

// The limit in force: a positive whole number of days in DAZL_REASON_MAX_AGE_DAYS, else the default.
export function reasonMaxAgeDays(env: Record<string, string | undefined>): number {
  const raw = (env.DAZL_REASON_MAX_AGE_DAYS ?? '').trim()
  const days = /^\d{1,5}$/.test(raw) ? Number(raw) : 0
  return days > 0 ? days : REASON_MAX_AGE_DAYS_DEFAULT
}

// The dated-reason window in force: a positive whole number of days in DAZL_DATED_REASON_DAYS, else the default; capped by the limit.
export function datedReasonWindowDays(env: Record<string, string | undefined> = typeof process === 'undefined' ? {} : process.env): number {
  const raw = (env.DAZL_DATED_REASON_DAYS ?? '').trim()
  const days = /^\d{1,5}$/.test(raw) ? Number(raw) : 0
  return Math.min(days > 0 ? days : DATED_REASON_WINDOW_DAYS_DEFAULT, reasonMaxAgeDays(env))
}

// "October 2026", "Oct. 2026": a month and a year with no day. Whole tokens only.
const MONTH_ONLY = new RegExp(`(?<![\\p{L}\\p{N}])(${MON})\\.?,?\\s+(?:of\\s+)?(\\d{4})(?![\\p{L}\\p{N}])`, 'giu')
interface Stated { index: number; end: number; days: string[]; month: string | null }
// Every date the text states, with where it stands: a full date (lib/scan/date-in-text.ts; a numeric date that reads two ways carries
// both readings), or a month and a year that are not part of a full date.
function statedDates(text: string): Stated[] {
  const full: Stated[] = dateMentions(text).map(m => ({ index: m.index, end: m.end, days: m.readings, month: null }))
  const months: Stated[] = []
  for (const m of text.matchAll(MONTH_ONLY)) {
    const index = m.index, end = index + m[0].length, year = Number(m[2]), month = monthNo(m[1])
    if (!month || year < 2000 || year > 2100 || full.some(f => index < f.end && end > f.index)) continue
    months.push({ index, end, days: [], month: `${year}-${String(month).padStart(2, '0')}` })
  }
  return [...full, ...months]
}
const utcDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())

// The reason's age in whole days against today, from the text that dates it; null when the text states no date. Several dates: the
// earliest is the event's. A month with no day counts as its last day, or as today while that month is still running. A date that
// reads two ways (8/10/2026) states no day and is not used.
export function reasonAgeDays(dateText: string | null | undefined, today: Date): number | null {
  const now = utcDay(today), thisMonth = today.toISOString().slice(0, 7)
  const times = statedDates(dateText ?? '').flatMap(s => {
    if (s.month) return [s.month === thisMonth ? now : Date.UTC(Number(s.month.slice(0, 4)), Number(s.month.slice(5)), 0)]
    return s.days.length === 1 ? [Date.parse(`${s.days[0]}T00:00:00Z`)] : []
  })
  return times.length ? Math.round((now - Math.min(...times)) / DAY_MS) : null
}

// THE limit, for every place that judges or shows the age of a reason (the proof check, the dated sources it reads, the card's hold,
// outreach's currentness check, the run report). On the server it is the setting. Code that runs in the browser cannot read the
// server's settings: there the lead itself carries the limit (reason_max_age_days, put on each lead by GET /api/leads) and passes it
// here. Nothing else keeps a number of its own.
export function reasonLimitDays(carried?: number | null): number {
  if (typeof carried === 'number' && Number.isInteger(carried) && carried > 0) return carried
  return reasonMaxAgeDays(typeof process === 'undefined' ? {} : process.env)
}

// Stale: older than the limit, or dated more than a day ahead (a wrong date). No date is not a stale date.
export const reasonStale = (ageDays: number | null, maxAgeDays: number): boolean =>
  ageDays !== null && (ageDays > maxAgeDays || ageDays < -REASON_FUTURE_SLACK_DAYS)

// What the stored lead says in place of the date that was dropped (timing_note, at most 300 characters).
export function reasonStaleNote(day: string, ageDays: number, maxAgeDays: number): string {
  return ageDays < 0
    ? `reason_stale: the reason is dated ${day}, ${-ageDays} days in the future, so the date is wrong. It is not shown as a date.`
    : `reason_stale: the reason is dated ${day}, ${ageDays} days ago; the limit is ${maxAgeDays} days. It is not a reason to act now.`
}
// What the card says of a lead whose date was dropped that way (the stored note above): the date was found and is not usable, which is
// not the same as a page with no date. Null for any other note.
export function reasonStaleHold(note: string | null | undefined): string | null {
  const m = /^reason_stale: the reason is dated (\d{4}-\d{2}-\d{2}), \d+ days (ago|in the future)/.exec(note ?? '')
  if (!m) return null
  return m[2] === 'ago'
    ? `The signal is dated ${m[1]}, which is older than the limit. It stays here as background; it is not a reason to write now.`
    : `The signal is dated ${m[1]}, which is in the future, so the date is not trusted. Open the proof to check it.`
}
export const DATE_UNCERTAIN_NOTE = `date_uncertain: two or more other dates stand within ${DATE_RIVAL_WINDOW} characters of the quote, so the day may be another item's`

const plain = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
const words = (s: string) => plain(s).match(/[\p{L}\p{N}]+/gu) ?? []
// The other dates near the quote. `found` is whether the quote stands on the page at all (as its words, in order, whatever the
// punctuation between them; an ellipsis in the quote may skip up to 400 characters). `rivals` are the distinct dates, other than the
// lead's own day, that stand wholly within DATE_RIVAL_WINDOW characters either side of the quote: a calendar day as YYYY-MM-DD, a month
// with no day as YYYY-MM (never the month of the lead's own day), a numeric date that reads two ways as written. With the quote in
// several places, the place with the fewest counts. Two or more is a conflict; one is not.
export function dateRivals(page: string, quote: string | null | undefined, ownDay: string): { found: boolean; rivals: string[]; conflict: boolean } {
  const fragments = (quote ?? '').split(/…|\.{3}/).map(words).filter(w => w.length > 0)
  if (fragments.flat().join(' ').length < 12) return { found: false, rivals: [], conflict: false }
  const text = plain(page)
  const place = new RegExp(fragments.map(w => w.join('[^\\p{L}\\p{N}]+')).join('[\\s\\S]{0,400}?'), 'gu')
  const dates = statedDates(text)
  let best: string[] | null = null
  for (const m of text.matchAll(place)) {
    const from = m.index - DATE_RIVAL_WINDOW, to = m.index + m[0].length + DATE_RIVAL_WINDOW
    const near = new Set<string>()
    for (const d of dates) {
      if (d.index < from || d.end > to) continue
      if (d.month) { if (!ownDay.startsWith(d.month)) near.add(d.month) }
      else if (!d.days.includes(ownDay)) near.add(d.days.length === 1 ? d.days[0] : text.slice(d.index, d.end))
    }
    if (best === null || near.size < best.length) best = [...near]
  }
  return { found: best !== null, rivals: best ?? [], conflict: (best?.length ?? 0) >= 2 }
}

// The calendar days the page prints beside the quote, for each place the quote stands: every full date that reads one way and stands
// wholly within DATE_RIVAL_WINDOW characters either side of it, with the few characters before it (a caller leaves out a day that
// follows an edit or copyright label: that day is the page's, not the item's). No place: the quote is not on the page.
export function daysBesideQuote(page: string, quote: string | null | undefined): { day: string; before: string }[][] {
  const fragments = (quote ?? '').split(/…|\.{3}/).map(words).filter(w => w.length > 0)
  if (fragments.flat().join(' ').length < 12) return []
  const text = plain(page)
  const place = new RegExp(fragments.map(w => w.join('[^\\p{L}\\p{N}]+')).join('[\\s\\S]{0,400}?'), 'gu')
  const dates = dateMentions(text).filter(m => m.day !== null)
  return [...text.matchAll(place)].map(m => {
    const from = m.index - DATE_RIVAL_WINDOW, to = m.index + m[0].length + DATE_RIVAL_WINDOW
    return dates.filter(d => d.index >= from && d.end <= to).map(d => ({ day: d.day!, before: text.slice(Math.max(0, d.index - 40), d.index) }))
  })
}

// What a run's report says about these rules: the limit in force, and how many leads each rule touched.
export function reasonDateCounts(leads: { reason_stale?: boolean; date_certain?: boolean }[], maxAgeDays: number): { max_age_days: number; stale: number; date_uncertain: number } {
  return { max_age_days: maxAgeDays, stale: leads.filter(l => l.reason_stale === true).length, date_uncertain: leads.filter(l => l.date_certain === false).length }
}
