// The one page every task on search or leads starts from (AGENTS.md, "The loop"): what the latest recorded release of a search found,
// why each lead it accepted is not Ready, why each company was ruled out, and what moved since the release before it. Read from the
// rows lib/evals/trajectdb.ts copies to TrajectDB; counts and codes only. A value a record does not hold is "unknown", never 0.
import type { Score } from './trajectdb.ts'
import { isTracedPageRead, pageReadFailure } from './page-read-failure.ts'

export interface SpanRow { trace_id: string; name?: string; start_time?: number | string; attributes: unknown }
type Attrs = Record<string, unknown>
export interface Run { trace: string; job: string; attempt: number; release: string; at: number; accepted: Score; ready: Score; named: Score; reachable: Score; minutes: Score; failed: Score; cost: Score; whole: boolean }
export type Reasons = Map<string, number>
export interface RunReasons { notReady: Reasons; review: Reasons; ruledOut: Reasons; pageReadFailures?: Reasons }

export const GOAL_READY = 5, GOAL_RUNS = 3
const RECENT = 3, STOP_AFTER = 2

export function attributesOf(row: SpanRow): Attrs {
  let a = row.attributes
  if (typeof a === 'string') try { a = JSON.parse(a) } catch { return {} }
  return a && typeof a === 'object' && !Array.isArray(a) ? a as Attrs : {}
}
const num = (v: unknown): Score => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : 'unknown'
}
// nanoseconds, or a date in words; the store's own order stands when neither can be read
export const timeOf = (v: unknown): number => { const n = num(v); return n !== 'unknown' ? n : (Date.parse(String(v)) || 0) * 1e6 }
const yes = (v: unknown) => v === true || v === 'true'

/** The production runs of one request, newest first: the last attempt of each search only. */
export function runsOf(rows: readonly SpanRow[], group: string): Run[] {
  const last = new Map<string, Run>()
  for (const row of rows) {
    const a = attributesOf(row)
    if (a['trajectdb.rollout_group_id'] !== group || a['deployment.environment'] !== 'production') continue
    const steps = num(a['dazl.steps'])
    // A record with no steps holds none of its scores. One cut short (a long page, say) still holds its leads, and its scores already
    // read unknown where they need what was cut (searchScores); only the counts over its steps, failures and cost, may be short.
    const held = typeof steps === 'number' && steps > 0, whole = held && yes(a['dazl.capture_complete'])
    const score = (key: string): Score => held ? num(a[key]) : 'unknown'
    const run: Run = {
      trace: row.trace_id, job: String(a['session.id'] ?? row.trace_id), attempt: Number(a['dazl.attempt']) || 0,
      release: typeof a['service.version'] === 'string' ? a['service.version'] : 'unknown', at: timeOf(row.start_time), whole,
      accepted: score('dazl.accepted_count'), ready: score('dazl.ready_count'), named: score('dazl.named_person_rate'), reachable: score('dazl.reachable_rate'),
      minutes: score('dazl.minutes_to_30_leads'), failed: whole ? score('dazl.failed_steps') : 'unknown',
      cost: whole && yes(a['dazl.cost_complete']) ? num(a['dazl.cost_usd']) : 'unknown',
    }
    const seen = last.get(run.job)
    if (!seen || run.attempt > seen.attempt || (run.attempt === seen.attempt && run.at > seen.at)) last.set(run.job, run)
  }
  return [...last.values()].sort((a, b) => b.at - a.at)
}

/** Why each accepted lead is not Ready, why each lead waits for a person's review and why each company was ruled out, by trace. */
export function reasonsOf(rows: readonly SpanRow[]): Map<string, RunReasons> {
  const out = new Map<string, RunReasons>()
  for (const row of rows) {
    const a = attributesOf(row)
    const at: RunReasons = out.get(row.trace_id) ?? { notReady: new Map(), review: new Map(), ruledOut: new Map() }
    out.set(row.trace_id, at)
    if (isTracedPageRead(row.name)) {
      const ok = a['dazl.ok']
      if (ok !== true && ok !== false && ok !== 'true' && ok !== 'false') continue
      const failures = at.pageReadFailures ??= new Map()
      if (ok === false || ok === 'false') {
        const reason = pageReadFailure(a['dazl.reason']) ?? 'unknown'
        failures.set(reason, (failures.get(reason) ?? 0) + 1)
      }
      continue
    }
    const reason = typeof a['dazl.reason'] === 'string' && a['dazl.reason'] ? a['dazl.reason'] : 'no reason recorded'
    // a readiness row that does not say whether the lead is Ready is left out, so the page reads the record as incomplete
    const into = row.name === 'lead.readiness' ? (a['dazl.ready'] === undefined || yes(a['dazl.ready']) ? null : at.notReady)
      : row.name !== 'lead.decision' ? null : a['dazl.decision'] === 'rejected' ? at.ruledOut : a['dazl.decision'] === 'review' ? at.review : null
    into?.set(reason, (into.get(reason) ?? 0) + 1)
  }
  return out
}

const SAID: Record<string, string> = {
  no_contact_found: 'named, no contact found', office_phone_only: 'only an office phone', linkedin_only: 'only a LinkedIn profile',
  shared_inbox_only: 'only a shared inbox', role_unconfirmed: 'role not confirmed', no_named_person: 'nobody named', no_usable_date: 'no usable date',
  'sorting:not_end_buyer': 'not a buyer (directory, article, service firm)', 'sorting:not_a_fit': 'not the kind of company asked for',
}
const say = (code: string) => SAID[code] ? `${SAID[code]} [${code}]` : code
const show = (s: Score, unit = '') => s === 'unknown' ? 'unknown' : `${unit === '$' ? '$' : ''}${unit === '$' ? s.toFixed(2) : s}`
const mean = (runs: readonly Run[], of: (r: Run) => Score): Score => {
  const all = runs.map(of)
  return all.length && all.every((v): v is number => v !== 'unknown') ? Math.round(all.reduce((a, b) => a + b, 0) / all.length * 10) / 10 : 'unknown'
}
const change = (now: Score, before: Score) => now === 'unknown' || before === 'unknown' ? 'unknown' : `${now - before > 0 ? '+' : ''}${Math.round((now - before) * 10) / 10}`

/** How many of the newest releases in a row did not raise Ready over the release before each. An unknown ends the row. */
export function withoutRise(runs: readonly Run[]): number {
  const means = [...new Set(runs.map(r => r.release))].map(release => mean(runs.filter(r => r.release === release).slice(0, RECENT), r => r.ready))
  let n = 0
  while (n + 1 < means.length) {
    const now = means[n], before = means[n + 1]
    if (now === 'unknown' || before === 'unknown' || now > before) break
    n++
  }
  return n
}

/** The releases to print: the newest recorded one, or the one asked for, and the one recorded before it. */
export function releasesOf(runs: readonly Run[], asked?: string): { now: Run[]; before: Run[] } {
  const order = [...new Set(runs.map(r => r.release))]
  const i = asked ? order.findIndex(r => r.startsWith(asked)) : 0
  const pick = (release: string | undefined) => release === undefined ? [] : runs.filter(r => r.release === release).slice(0, RECENT)
  return i < 0 ? { now: [], before: [] } : { now: pick(order[i]), before: pick(order[i + 1]) }
}

/** The page. `live` is the commit the site serves, or null when it could not be read; `stalled` is withoutRise of the search's runs. */
export function whyReport(request: string, now: readonly Run[], before: readonly Run[], reasons: ReadonlyMap<string, RunReasons>, live: string | null, stalled = 0): string {
  const lines = [`Search: ${request}`]
  if (!now.length) return [...lines, 'No recorded run. Run the search on the live site, copy its trace to TrajectDB, then run this again.'].join('\n')
  const newest = now[0], { release, accepted, ready } = newest
  const stale = live !== null && release !== 'unknown' && release !== live
  const state = release === 'unknown' ? 'the run did not record its release' : live === null ? 'could not read what is live' : stale ? `NOT LIVE: the site serves ${live.slice(0, 8)}` : 'live now'
  lines.push(`Release: ${release.slice(0, 8)} (${state})`, '')
  const percent = (s: Score) => s === 'unknown' ? 'unknown' : `${Math.round(s * 100)}%`
  for (const [i, r] of now.entries()) {
    const speed = r.minutes === 'unknown' && r.accepted !== 'unknown' && r.accepted < 30 ? 'never reached 30 leads' : `30 leads in ${show(r.minutes)} min`
    lines.push(`Run ${i + 1}${i ? '' : ' (newest)'}: ${show(r.ready)} Ready of ${show(r.accepted)} accepted · named ${percent(r.named)} · reachable ${percent(r.reachable)} · ${speed} · ${show(r.failed)} failed steps · cost ${show(r.cost, '$')}${r.whole ? '' : ' · record cut short'} · trace ${r.trace}`)
  }
  const missed = now.findIndex(r => r.ready === 'unknown' || r.ready < GOAL_READY), inRow = missed < 0 ? now.length : missed
  lines.push(`Goal: ${GOAL_READY}+ Ready in ${GOAL_RUNS} runs in a row on this release. Now at ${inRow} of ${GOAL_RUNS}.`)

  // The losses are the newest run's: one record, so each count can be checked against its trace.
  const top: RunReasons = reasons.get(newest.trace) ?? { notReady: new Map(), review: new Map(), ruledOut: new Map() }
  const list = (m: Reasons) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const pageCounts = top.pageReadFailures && list(top.pageReadFailures).map(([reason, n]) => `${n} ${reason}`).join(', ')
  const pageSummary = pageCounts || (newest.whole && top.pageReadFailures ? '0' : 'unknown')
  lines.push(`Failed page reads (newest run${newest.whole ? '' : ', partial trace'}): ${pageSummary}.`)
  const rows = [...top.notReady.values()].reduce((a, b) => a + b, 0)
  const expected = accepted === 'unknown' || ready === 'unknown' ? null : accepted - ready
  // A company ruled out may be ruled out rightly, so only a reason an accepted lead is held for is ever called the biggest loss,
  // and only when every such lead has its row.
  const sure = expected !== null && expected === rows
  const biggest = sure ? Math.max(0, ...top.notReady.values()) : 0
  const section = (title: string, m: Reasons, none: string) => {
    lines.push('', title)
    if (!m.size) lines.push(`  ${none}`)
    for (const [code, n] of list(m)) lines.push(`  ${String(n).padStart(3)}  ${say(code)}${m === top.notReady && n === biggest ? '   <- biggest loss' : ''}`)
  }
  section('Accepted but not Ready (newest run):', top.notReady, expected === 0 ? 'none' : 'unknown: no reasons recorded')
  if (!sure && rows) lines.push(`  Record incomplete: ${expected ?? 'an unknown number of'} leads are not Ready, ${rows} have a row.`)
  if (top.review.size) section('Held for a person to review (newest run):', top.review, '')
  section('Ruled out (newest run; right when the company is not a buyer):', top.ruledOut, 'unknown: none recorded')
  if (top.ruledOut.size && !newest.whole) lines.push('  The record was cut short, so more may have been ruled out.')

  lines.push('', before.length ? `Change since ${before[0].release.slice(0, 8)} (average of up to ${RECENT} runs each):` : 'Change: no earlier release recorded for this search.')
  if (before.length) for (const [label, of] of [['Ready', (r: Run) => r.ready], ['accepted', (r: Run) => r.accepted], ['minutes to 30 leads', (r: Run) => r.minutes]] as const) {
    const a = mean(now, of), b = mean(before, of)
    lines.push(`  ${label}: ${show(b)} -> ${show(a)} (${change(a, b)})`)
  }

  const fix = accepted !== 'unknown' && accepted < GOAL_READY ? 'too few companies were accepted to reach the goal: read the ruled-out reasons and the trace, and find where real buyers are lost.'
    : `make one change that lowers the biggest loss: ${list(top.notReady).filter(([, n]) => n === biggest).map(([code]) => code).join(' or ')}. It is done when a run on the live site shows that count lower and Ready higher. Otherwise revert it.`
  // What the loop in AGENTS.md says to do with this page, so an agent reads its next step and not only the numbers.
  const next = live === null ? 'What is live could not be read. Check the health page of the site, then run this again. Do not write code from this page.'
    : stale || release === 'unknown' ? 'Run this search on the live release and copy its trace, then run this again. Do not write code from this page.'
    : inRow >= GOAL_RUNS ? 'The goal is met. Stop work on this search and tell the owner.'
    : ready === 'unknown' || (expected !== 0 && !sure) ? 'The record is incomplete. Run the search again before writing code.'
    : ready >= GOAL_READY ? 'Run the search again: this release has not met the goal often enough yet.'
    : stalled >= STOP_AFTER ? `The last ${stalled} releases did not raise Ready. If two of them were fixes for this search, STOP and tell the owner whether this is a code problem or the data does not exist. If not, ${fix}`
    : `${fix[0].toUpperCase()}${fix.slice(1)}`
  lines.push('', `Next: ${next}`)
  return lines.join('\n')
}
