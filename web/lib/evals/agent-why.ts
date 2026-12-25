// `npm run why -- --agents`: where the agents that build dazl lose work, so a lost piece of work is picked up instead of forgotten.
// Read from the agent rows in TrajectDB (one row per event of a task) and from the pull requests on GitHub. Counts, task ids, pull
// request numbers and check names only: an agent's messages and tool output are never read. What could not be read is said, never 0.
import { attributesOf, type SpanRow } from './why.ts'

export interface PullRequest { number: number; open: boolean; mergedAt: number | null; mergeCommit: string | null }
export interface Agents {
  events: readonly SpanRow[]; red: readonly SpanRow[]; errors: ReadonlyMap<string, number>
  /** each task's newest row of any kind, and the newest row of all; milliseconds */
  seen: ReadonlyMap<string, number>; newest: number | null
  /** null when GitHub could not be read */
  pulls: ReadonlyMap<number, PullRequest> | null
  /** commits on main that the live site does not serve yet; null when that could not be read */
  waiting: ReadonlySet<string> | null
  now: number; hours: number; project: string
}
interface Task { id: string; started: boolean; ended: boolean; prs: Set<number>; failures: string[]; stops: number }

export const QUIET_MIN = 60
const ms = (v: unknown) => Math.floor(Number(v) / 1e6)
const MIN = 60_000

const inputOf = (a: Record<string, unknown>): Record<string, unknown> => attributesOf({ trace_id: '', attributes: a.input })
/** An error message as a cause that can be counted: no address, path, id or number, and short. */
export function causeOf(message: unknown): string {
  const s = typeof message === 'string' ? message : ''
  return s.replace(/\S+@\S+|\w+:\/\/\S+|(?:~|\.{0,2})\/\S+|["'`][^"'`]*["'`]/g, '…').replace(/\b(?=\w*\d)\w+\b/g, '#').replace(/\s+/g, ' ').trim().slice(0, 90) || 'no message recorded'
}

/** What each task of the project did, from its events. */
export function tasksOf(events: readonly SpanRow[], project: string): Map<string, Task> {
  const out = new Map<string, Task>()
  for (const row of [...events].sort((a, b) => Number(a.start_time) - Number(b.start_time))) {
    const a = attributesOf(row), id = typeof a.run === 'string' ? a.run : ''
    if (!id.startsWith(`${project}-`)) continue
    const task = out.get(id) ?? { id, started: false, ended: false, prs: new Set(), failures: [], stops: 0 }
    out.set(id, task)
    const input = inputOf(a)
    // a task that is started again after it ended is running again
    if (row.name === 'dispatched') { task.started = true; task.ended = false }
    else if (row.name === 'merged') task.ended = true
    else if (row.name === 'status' && (input.status === 'done' || input.status === 'dropped')) task.ended = true
    else if (row.name === 'pr_opened' && Number.isInteger(input.prNumber)) task.prs.add(input.prNumber as number)
    else if (row.name === 'failed') task.failures.push(causeOf(input.error))
    else if (row.name === 'interrupted') task.stops++
  }
  return out
}

/** The checks that failed, by how many different versions of a pull request each one failed on; and each pull request's newest red version. */
export function redChecks(rows: readonly SpanRow[]): { byCheck: Map<string, number>; heads: Map<number, { head: string; at: number; checks: string[] }> } {
  const failed = new Map<string, Set<string>>(), heads = new Map<number, { head: string; at: number; checks: string[] }>()
  for (const row of rows) {
    const c = inputOf(attributesOf(row)).checks as { headSha?: unknown; prNumber?: unknown; items?: unknown } | undefined
    if (!c || typeof c.headSha !== 'string' || typeof c.prNumber !== 'number' || !Array.isArray(c.items)) continue
    const names = (c.items as { name?: unknown; state?: unknown }[]).filter(i => i?.state === 'failure' && typeof i.name === 'string')
      // a summary check carries its run number; without it the same check would read as a new one each time
      .map(i => (i.name as string).replace(/ \(run \d+\)$/, ''))
    for (const name of names) failed.set(name, (failed.get(name) ?? new Set()).add(c.headSha))
    const at = Number(row.start_time)
    if (names.length && at >= (heads.get(c.prNumber)?.at ?? 0)) heads.set(c.prNumber, { head: c.headSha, at, checks: [...new Set(names)] })
  }
  return { byCheck: new Map([...failed].map(([k, v]) => [k, v.size])), heads }
}

const listed = (items: readonly string[]) => items.length > 8 ? `${items.slice(0, 8).join(', ')} and ${items.length - 8} more` : items.join(', ')
const ago = (minutes: number) => minutes < 120 ? `${Math.round(minutes)} min` : `${Math.round(minutes / 60)} h`

export function agentReport(d: Agents): string {
  const lines = [`Agents: ${d.project}, last ${d.hours} h`]
  const quiet = d.newest === null ? null : (d.now - d.newest) / MIN
  lines.push(quiet === null ? 'No agent activity is recorded.' : quiet > QUIET_MIN
    ? `Newest agent record: ${ago(quiet)} ago. The agents are idle, or their records no longer reach TrajectDB.` : `Newest agent record: ${ago(quiet)} ago.`)

  const tasks = [...tasksOf(d.events, d.project).values()], started = tasks.filter(t => t.started)
  // a task with no row in the window is not judged: when it last moved is not known
  const still = (t: Task) => { const at = d.seen.get(t.id); return at !== undefined && (d.now - at) / MIN > QUIET_MIN }
  const red = redChecks(d.red)
  // A task can open more than one pull request, and two tasks can share one: each is judged once, with the task that moved last.
  const work = new Map<number, { task: Task; pr: PullRequest }>()
  for (const task of tasks) for (const n of task.prs) {
    const pr = d.pulls?.get(n), held = work.get(n)
    if (pr && (!held || (d.seen.get(task.id) ?? 0) >= (d.seen.get(held.task.id) ?? 0))) work.set(n, { task, pr })
  }
  const all = [...work.values()]
  type Work = (typeof all)[number]
  const name = (w: Work) => `${w.task.id} (#${w.pr.number})`

  const merged = all.filter(w => w.pr.mergedAt !== null)
  const late = d.waiting ? merged.filter(w => d.waiting!.has(w.pr.mergeCommit ?? '') && (d.now - w.pr.mergedAt!) / MIN > QUIET_MIN) : []
  // The red rows say a version failed. A later version that passed leaves no red row, so the page says "after a failed check".
  const openStill = all.filter(w => w.pr.open && still(w.task))
  const redOpen = openStill.filter(w => red.heads.has(w.pr.number)), waitingOpen = openStill.filter(w => !red.heads.has(w.pr.number))
  const dropped = all.filter(w => !w.pr.open && w.pr.mergedAt === null)
  const known = new Set(tasks.flatMap(t => [...t.prs]))
  const orphans = [...(d.pulls?.values() ?? [])].filter(p => p.open && !known.has(p.number)).map(p => `#${p.number}`)
  const stalled = started.filter(t => !t.ended && !t.prs.size && still(t))
  const causes = new Map<string, Set<string>>()
  for (const t of tasks) for (const c of t.failures) causes.set(c, (causes.get(c) ?? new Set()).add(t.id))

  lines.push(`Tasks started: ${started.length} · with a PR: ${started.filter(t => t.prs.size > 0).length} · PRs merged: ${d.pulls ? merged.length : 'unknown'}`, '',
    'Work that stopped before it reached dazl.ai (nearest to done first):')
  const row = (n: number | null, what: string, ids: readonly string[] = []) => lines.push(`  ${(n === null ? '?' : String(n)).padStart(3)}  ${what}${ids.length ? `: ${listed(ids)}` : ''}`)
  row(d.pulls && d.waiting ? late.length : null, `merged over ${QUIET_MIN} min ago, not live`, late.map(name))
  row(d.pulls ? waitingOpen.length : null, `PR open, nobody on it for ${QUIET_MIN} min`, waitingOpen.map(name))
  row(d.pulls ? redOpen.length : null, `PR open after a failed check, nobody on it for ${QUIET_MIN} min`, redOpen.map(name))
  row(d.pulls ? orphans.length : null, 'PR open that no task here worked on', orphans)
  row(stalled.length, `started, no PR and no ending, quiet for ${QUIET_MIN} min`, stalled.map(t => t.id))
  row(d.pulls ? dropped.length : null, 'PR closed without merging (its work may have shipped in another PR)', dropped.map(name))
  if (!d.pulls) lines.push('  GitHub could not be read, so what became of the PRs is unknown.')
  else if (!d.waiting) lines.push('  What is live could not be read, so merged work that is not live is unknown.')

  const table = (title: string, rows: [string, number][], unit: string) => {
    if (!rows.length) return
    lines.push('', title)
    for (const [k, n] of rows.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6)) lines.push(`  ${String(n).padStart(3)}  ${k}${unit}`)
  }
  table('Why tasks failed (tasks per cause):', [...causes].map(([k, v]) => [k, v.size]), '')
  table('Checks that failed most (different PR versions each failed on):', [...red.byCheck], '')
  table('Tools that returned an error (calls):', [...d.errors], '')
  const stops = tasks.filter(t => t.stops > 0).length
  if (stops) lines.push('', `Tasks stopped or redirected while they ran: ${stops}`)

  const topCause = [...causes].filter(([, v]) => v.size > 1).sort((a, b) => b[1].size - a[1].size)[0]
  const topCheck = [...red.byCheck].filter(([, n]) => n > 1).sort((a, b) => b[1] - a[1])[0]
  // One thing at a time, and finish before starting: work nearest to the live site comes before any new fix.
  const next = !d.pulls || !d.waiting ? 'What is open or live could not be read. Fix that read first, then run this again.'
    : late.length ? `Deploy what is merged, then check it on the live site: ${listed(late.map(name))}.`
    : waitingOpen.length ? `Finish ${name(waitingOpen[0])}: review it, merge it and check it on the live site, or close it and say why. Start nothing new before that.`
    : redOpen.length ? `Finish ${name(redOpen[0])}: a check failed on it (${listed(red.heads.get(redOpen[0].pr.number)!.checks)}). Fix it if it still fails, then review and merge it, or close it and say why. Start nothing new before that.`
    : orphans.length ? `Decide on ${orphans[0]}: give it to one task to finish, or close it and say why.`
    : stalled.length ? `Ask ${stalled[0].id} what blocks it. Finish it or end it with the reason.`
    : topCause ? `Fix the cause that stopped ${topCause[1].size} tasks: ${topCause[0]}`
    : topCheck ? `Find why ${topCheck[0]} failed on ${topCheck[1]} PR versions, and make agents run it before they push.`
    : quiet === null || quiet > QUIET_MIN ? 'No lost work is recorded, but the records may have stopped. Check that agents still write to TrajectDB.'
    : 'No lost work is recorded. Take the next step from `npm run why`.'
  lines.push('', `Next: ${next}`)
  return lines.join('\n')
}

/** The live commits and pull requests, as GitHub's own answers give them. */
export function pullsOf(answers: readonly unknown[]): Map<number, PullRequest> {
  const out = new Map<number, PullRequest>()
  for (const p of answers as { number?: unknown; state?: unknown; merged_at?: unknown; merge_commit_sha?: unknown }[]) {
    if (typeof p?.number !== 'number') continue
    const at = typeof p.merged_at === 'string' ? Date.parse(p.merged_at) : NaN
    out.set(p.number, { number: p.number, open: p.state === 'open', mergedAt: Number.isFinite(at) ? at : null, mergeCommit: typeof p.merge_commit_sha === 'string' ? p.merge_commit_sha : null })
  }
  return out
}
export const seenOf = (rows: readonly { task?: unknown; last?: unknown }[]) =>
  new Map(rows.filter(r => typeof r.task === 'string' && Number(r.last) > 0).map(r => [r.task as string, ms(r.last)]))
