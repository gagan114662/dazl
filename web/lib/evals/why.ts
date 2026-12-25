// The one page every task on search or leads starts from (AGENTS.md, "The loop"): what the latest recorded release of a search found,
// why each lead it accepted is not Ready, why each company was ruled out, and what moved since the release before it. Read from the
// rows lib/evals/trajectdb.ts copies to TrajectDB; counts and codes only. A value a record does not hold is "unknown", never 0.
import type { Score } from './trajectdb.ts'

export interface SpanRow { trace_id: string; name?: string; start_time?: number | string; attributes: unknown }
type Attrs = Record<string, unknown>
export interface Run { trace: string; job: string; attempt: number; release: string; at: number; accepted: Score; ready: Score; minutes: Score; failed: Score; cost: Score }
export type Reasons = Map<string, number>
export interface RunReasons { notReady: Reasons; ruledOut: Reasons }

export const GOAL_READY = 5, GOAL_RUNS = 3
const RECENT = 3

export function attributesOf(row: SpanRow): Attrs {
  let a = row.attributes
  if (typeof a === 'string') try { a = JSON.parse(a) } catch { return {} }
  return a && typeof a === 'object' && !Array.isArray(a) ? a as Attrs : {}
}
const num = (v: unknown): Score => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN
  return Number.isFinite(n) ? n : 'unknown'
}
const yes = (v: unknown) => v === true || v === 'true'

/** The production runs of one request, newest first: the last attempt of each search only. */
export function runsOf(rows: readonly SpanRow[], group: string): Run[] {
  const last = new Map<string, Run>()
  for (const row of rows) {
    const a = attributesOf(row)
    if (a['trajectdb.rollout_group_id'] !== group || a['deployment.environment'] !== 'production') continue
    const steps = num(a['dazl.steps'])
    // a record with no steps, or one that says it is incomplete, does not hold what its scores need
    const held = typeof steps === 'number' && steps > 0 && yes(a['dazl.capture_complete'])
    const score = (key: string): Score => held ? num(a[key]) : 'unknown'
    const run: Run = {
      trace: row.trace_id, job: String(a['session.id'] ?? row.trace_id), attempt: Number(a['dazl.attempt']) || 0,
      release: typeof a['service.version'] === 'string' ? a['service.version'] : 'unknown', at: Number(row.start_time) || 0,
      accepted: score('dazl.accepted_count'), ready: score('dazl.ready_count'), minutes: score('dazl.minutes_to_30_leads'), failed: score('dazl.failed_steps'),
      cost: held && yes(a['dazl.cost_complete']) ? num(a['dazl.cost_usd']) : 'unknown',
    }
    const seen = last.get(run.job)
    if (!seen || run.attempt > seen.attempt || (run.attempt === seen.attempt && run.at > seen.at)) last.set(run.job, run)
  }
  return [...last.values()].sort((a, b) => b.at - a.at)
}

/** Why each accepted lead is not Ready and why each company was ruled out, by trace. */
export function reasonsOf(rows: readonly SpanRow[]): Map<string, RunReasons> {
  const out = new Map<string, RunReasons>()
  for (const row of rows) {
    const a = attributesOf(row)
    const at = out.get(row.trace_id) ?? { notReady: new Map(), ruledOut: new Map() }
    out.set(row.trace_id, at)
    const reason = typeof a['dazl.reason'] === 'string' && a['dazl.reason'] ? a['dazl.reason'] : 'no reason recorded'
    const into = row.name === 'lead.readiness' ? (yes(a['dazl.ready']) ? null : at.notReady)
      : row.name === 'lead.decision' && a['dazl.decision'] !== 'accepted' ? at.ruledOut : null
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

/** The releases to print: the newest recorded one, or the one asked for, and the one recorded before it. */
export function releasesOf(runs: readonly Run[], asked?: string): { now: Run[]; before: Run[] } {
  const order = [...new Set(runs.map(r => r.release))]
  const i = asked ? order.findIndex(r => r.startsWith(asked)) : 0
  const pick = (release: string | undefined) => release === undefined ? [] : runs.filter(r => r.release === release).slice(0, RECENT)
  return i < 0 ? { now: [], before: [] } : { now: pick(order[i]), before: pick(order[i + 1]) }
}

/** The page. `live` is the commit the site serves, or null when it could not be read. */
export function whyReport(request: string, now: readonly Run[], before: readonly Run[], reasons: ReadonlyMap<string, RunReasons>, live: string | null): string {
  const lines = [`Search: ${request}`]
  if (!now.length) return [...lines, 'No recorded run. Run the search on the live site, copy its trace to TrajectDB, then run this again.'].join('\n')
  const release = now[0].release
  const state = live === null ? 'could not read what is live' : release === live ? 'live now' : `NOT LIVE: the site serves ${live.slice(0, 8)}, so run the search again`
  lines.push(`Release: ${release.slice(0, 8)} (${state})`, '')
  for (const [i, r] of now.entries())
    lines.push(`Run ${i + 1}${i ? '' : ' (newest)'}: ${show(r.ready)} Ready of ${show(r.accepted)} accepted · 30 leads in ${show(r.minutes)} min · ${show(r.failed)} failed steps · cost ${show(r.cost, '$')} · trace ${r.trace}`)
  const passed = now.findIndex(r => r.ready === 'unknown' || r.ready < GOAL_READY)
  lines.push(`Goal: ${GOAL_READY}+ Ready in ${GOAL_RUNS} runs in a row. Now at ${passed < 0 ? now.length : passed} of ${GOAL_RUNS}.`)

  // The losses are the newest run's: one record, so each count can be checked against its trace.
  const top = reasons.get(now[0].trace) ?? { notReady: new Map(), ruledOut: new Map() }
  const list = (m: Reasons) => [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const biggest = Math.max(0, ...top.notReady.values(), ...top.ruledOut.values())
  const section = (title: string, m: Reasons, none: string) => {
    lines.push('', title)
    if (!m.size) lines.push(`  ${none}`)
    for (const [code, n] of list(m)) lines.push(`  ${String(n).padStart(3)}  ${say(code)}${n === biggest ? '   <- biggest loss' : ''}`)
  }
  // Rows missing from the store must not read as "nothing was lost".
  const heldRows = [...top.notReady.values()].reduce((a, b) => a + b, 0)
  const { accepted, ready } = now[0]
  const expected = accepted === 'unknown' || ready === 'unknown' ? null : accepted - ready
  section('Accepted but not Ready (newest run):', top.notReady, expected === 0 ? 'none' : 'unknown: no reasons recorded')
  if (expected !== null && heldRows && heldRows !== expected) lines.push(`  Record incomplete: ${expected} leads are not Ready, ${heldRows} have a row.`)
  section('Ruled out before that (newest run; right when the company is not a buyer):', top.ruledOut, 'none recorded')

  lines.push('', before.length ? `Change since ${before[0].release.slice(0, 8)} (average of up to ${RECENT} runs each):` : 'Change: no earlier release recorded for this search.')
  if (before.length) for (const [label, of] of [['Ready', (r: Run) => r.ready], ['accepted', (r: Run) => r.accepted], ['minutes to 30 leads', (r: Run) => r.minutes]] as const) {
    const a = mean(now, of), b = mean(before, of)
    lines.push(`  ${label}: ${show(b)} -> ${show(a)} (${change(a, b)})`)
  }
  return lines.join('\n')
}
