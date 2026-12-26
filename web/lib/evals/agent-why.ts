// `npm run why -- --agents`: where the agents that build dazl lose work, so a lost piece of work is picked up instead of forgotten.
// Read from the agent rows in TrajectDB (one row per event of a task) and from the pull requests on GitHub. Counts, task ids, pull
// request numbers and check names only: an agent's messages and tool output are never read. What could not be read is said, never 0.
import { attributesOf, timeOf, type SpanRow } from './why.ts'

export interface PullRequest {
  number: number; open: boolean | null; mergedAt: number | null | undefined; mergeCommit: string | null; updatedAt: number | null
}
export interface Agents {
  /** how tasks started, opened pull requests and ended, over a long fixed period, so forgotten work is still found */
  events: readonly SpanRow[]
  /** failures, stops and red check rows of the last `hours` */
  recent: readonly SpanRow[]; errors: ReadonlyMap<string, number>
  /** each task's newest row of any kind, in milliseconds, over the same period as `events` */
  seen: ReadonlyMap<string, number>
  /** null map: GitHub could not be read in full; null entry: an open PR has no usable number */
  pulls: ReadonlyMap<number | null, PullRequest | null> | null
  /** commits on main that the live site does not serve yet; null when that could not be read */
  waiting: ReadonlySet<string> | null
  now: number; hours: number; project: string
}
interface Task { id: string; started: boolean; ended: boolean; prs: Set<number>; currentPrs: Set<number> }

export const QUIET_MIN = 60, LONG_DAYS = 30
const MIN = 60_000
const inputOf = (a: Record<string, unknown>): Record<string, unknown> => attributesOf({ trace_id: '', attributes: a.input })
const taskOf = (a: Record<string, unknown>, project: string): string | null => typeof a.run === 'string' && a.run.startsWith(`${project}-`) && /^[\w-]{1,40}$/.test(a.run) ? a.run : null

// An error message can hold a name, a path or a key, and this page is pasted into issues: only these labels are ever printed.
const CAUSES: [string, RegExp][] = [
  ['usage limit reached', /usage limit|quota|out of credits/i], ['rate limited', /rate.?limit|too many requests|\b429\b|overloaded/i],
  ['sign-in or key refused', /unauthori[sz]ed|\b401\b|\bsign.?in\b|\blog.?in\b|api key|invalid key|credential|(?:invalid|expired|missing|revoked|refused) token|token (?:is |has )?(?:invalid|expired|missing|revoked|refused)/i],
  ['not allowed', /forbidden|\b403\b|permission|not permitted|denied/i], ['timed out', /time.?d?.?out|deadline/i],
  ['network failed', /network|socket|ECONN|ENOTFOUND|\bdns\b|connection/i], ['disk full', /ENOSPC|no space|disk full/i],
  ['out of memory', /out of memory|\bOOM\b|heap/i], ['working copy could not be prepared', /working copy|worktree|checkout|clone/i], ['conflict with main', /conflict/i],
]
const NO_CAUSE = 'no message recorded', OTHER_CAUSE = 'another cause (read the task)'
export const causeOf = (message: unknown): string => typeof message !== 'string' || !message ? NO_CAUSE : CAUSES.find(([, re]) => re.test(message))?.[0] ?? OTHER_CAUSE
const OTHER_CHECK = 'other check', OTHER_TOOL = 'other tool'
const PUBLIC_CHECKS = new Set([
  'acceptance-gate', 'backup-tests', 'browser', 'fast-pr', 'full-suite', 'live-check-gate', 'main-green',
  'migrations', 'never-again-gates', 'no-closing-keywords', 'prod-prebuilt', 'release-gate', 'release-preflight',
  'staging-prebuilt', 'static-quality', 'tagged-tests', 'team-journey', 'test-postgres', 'web-ci', 'web-preview',
])
const PUBLIC_TOOLS = new Set(['tool Bash', 'tool Read', 'tool Edit', 'tool Write', 'tool Glob', 'tool Grep', 'tool Agent'])
const checkLabel = (raw: string) => {
  const name = raw.replace(/ \(run \d+\)$/, '')
  return PUBLIC_CHECKS.has(name) || /^(?:sqlite|postgres)-shard \([1-6]\)$/.test(name) ? name : OTHER_CHECK
}
const publicToolCounts = (errors: ReadonlyMap<string, number>): [string, number][] => {
  const totals = new Map<string, number>()
  for (const [raw, count] of errors) {
    if (!Number.isSafeInteger(count) || count < 1) continue
    const label = PUBLIC_TOOLS.has(raw) ? raw : OTHER_TOOL
    totals.set(label, (totals.get(label) ?? 0) + count)
  }
  return [...totals]
}

/** What each task of the project did, from its events. */
export function tasksOf(events: readonly SpanRow[], project: string): Map<string, Task> {
  const out = new Map<string, Task>()
  for (const row of [...events].sort((a, b) => timeOf(a.start_time) - timeOf(b.start_time))) {
    const a = attributesOf(row), id = taskOf(a, project)
    if (!id) continue
    const task = out.get(id) ?? { id, started: false, ended: false, prs: new Set(), currentPrs: new Set() }
    out.set(id, task)
    const input = inputOf(a)
    // a task that is started again after it ended is running again
    if (row.name === 'dispatched') { task.started = true; task.ended = false; task.currentPrs.clear() }
    else if (row.name === 'merged') task.ended = true
    // the host closes a task that failed for good with a 'failed' row carrying the status, not a 'status' row; a failed turn it can resume carries none
    else if ((row.name === 'status' || row.name === 'failed') && (input.status === 'done' || input.status === 'dropped')) task.ended = true
    else if (row.name === 'pr_opened' && typeof input.prNumber === 'number' && Number.isSafeInteger(input.prNumber) && input.prNumber > 0) {
      task.prs.add(input.prNumber)
      task.currentPrs.add(input.prNumber)
    }
  }
  return out
}

/** The checks that failed, by how many different versions of a pull request each one failed on; and each pull request's newest red version. */
export function redChecks(rows: readonly SpanRow[], project: string): { byCheck: Map<string, number>; heads: Map<number, { at: number; checks: string[] }> } {
  const failed = new Map<string, Set<string>>(), heads = new Map<number, { at: number; checks: string[] }>()
  for (const row of rows) {
    const a = attributesOf(row), input = inputOf(a)
    if (row.name !== 'ci' || !taskOf(a, project) || input.ci !== 'red') continue
    const c = input.checks as { headSha?: unknown; prNumber?: unknown; items?: unknown } | undefined
    if (!c || typeof c.headSha !== 'string' || typeof c.prNumber !== 'number' || !Array.isArray(c.items)) continue
    const names = (c.items as { name?: unknown; state?: unknown }[]).filter(i => i?.state === 'failure' && typeof i.name === 'string')
      // a summary check carries its run number; without it the same check would read as a new one each time
      .map(i => checkLabel(i.name as string))
    for (const name of names) failed.set(name, (failed.get(name) ?? new Set()).add(c.headSha))
    const at = timeOf(row.start_time)
    if (names.length && at >= (heads.get(c.prNumber)?.at ?? 0)) heads.set(c.prNumber, { at, checks: [...new Set(names)] })
  }
  return { byCheck: new Map([...failed].map(([k, v]) => [k, v.size])), heads }
}

const listed = (items: readonly string[]) => items.length > 8 ? `${items.slice(0, 8).join(', ')} and ${items.length - 8} more` : items.join(', ')
const ago = (minutes: number) => minutes < 120 ? `${Math.round(minutes)} min` : `${Math.round(minutes / 60)} h`

export function agentReport(d: Agents): string {
  const lines = [`Agents: ${d.project}, last ${d.hours} h`]
  const observed = [...d.seen].filter(([id, at]) => taskOf({ run: id }, d.project) !== null && Number.isFinite(at) && at > 0)
  const newest = observed.reduce<number | null>((m, [, at]) => m === null || at > m ? at : m, null)
  const age = newest === null ? null : (d.now - newest) / MIN
  lines.push(age === null ? 'No agent activity is recorded.' : `Newest agent record: ${ago(age)} ago.${age > QUIET_MIN ? ' The agents are idle, or their records no longer reach TrajectDB.' : ''}`)

  const tasks = [...tasksOf(d.events, d.project).values()], since = d.now - d.hours * 60 * MIN
  const seen = new Map(observed)
  const lastSeen = (t: Task) => seen.get(t.id) ?? null
  const still = (t: Task) => { const at = lastSeen(t); return at !== null && (d.now - at) / MIN > QUIET_MIN }
  const current = observed.filter(([, at]) => at >= since)
  const red = redChecks(d.recent, d.project)
  // A task can open more than one pull request, and two tasks can share one: each is judged once, with the task that moved last.
  const owner = new Map<number, Task>()
  for (const task of tasks) for (const n of task.prs) if (!owner.has(n) || (lastSeen(task) ?? 0) >= (lastSeen(owner.get(n)!) ?? 0)) owner.set(n, task)
  const pulls = [...(d.pulls?.values() ?? [])].filter(p => p !== null), name = (p: PullRequest) => owner.has(p.number) ? `${owner.get(p.number)!.id} (#${p.number})` : `#${p.number}`

  // From GitHub and the live site alone, so it holds however old the task is and whatever the agents recorded.
  const late = pulls.filter(p => typeof p.mergedAt === 'number' && p.mergeCommit !== null && d.waiting?.has(p.mergeCommit) && (d.now - p.mergedAt) / MIN > QUIET_MIN)
  const mergeCommits = new Set(pulls.filter(p => typeof p.mergedAt === 'number').map(p => p.mergeCommit))
  // A commit with no direct match may belong to a known merge's ancestry.
  const unplaced = [...(d.waiting ?? [])].filter(sha => !mergeCommits.has(sha)).length
  const incompletePrs = d.pulls?.has(null) || pulls.some(p => p.open === null || p.mergedAt === undefined || p.updatedAt === null ||
    (typeof p.mergedAt === 'number' && p.mergeCommit === null))
  const quiet = pulls.filter(p => p.open === true && p.updatedAt !== null && (d.now - p.updatedAt) / MIN > QUIET_MIN)
  const open = quiet.filter(p => owner.has(p.number) && still(owner.get(p.number)!)), nobody = quiet.filter(p => !owner.has(p.number))
  // The red rows say a version failed. A later version that passed leaves no red row, so the page says "after a failed check".
  const redOpen = open.filter(p => red.heads.has(p.number)), waitingOpen = open.filter(p => !red.heads.has(p.number))
  const dropped = pulls.filter(p => p.open === false && p.mergedAt === null && owner.has(p.number) && p.updatedAt !== null && p.updatedAt >= since)
  const stalled = tasks.filter(t => t.started && !t.ended && !t.currentPrs.size && still(t))
  const activityMissing = tasks.some(t => t.started && !t.ended && lastSeen(t) === null)
  const ownershipActivityMissing = quiet.some(p => owner.has(p.number) && lastSeen(owner.get(p.number)!) === null)
  const causes = new Map<string, Set<string>>(), stops = new Set<string>()
  for (const row of d.recent) {
    const a = attributesOf(row), id = taskOf(a, d.project)
    if (!id) continue
    if (row.name === 'failed') { const c = causeOf(inputOf(a).error); causes.set(c, (causes.get(c) ?? new Set()).add(id)) }
    else if (row.name === 'interrupted') stops.add(id)
  }

  const known = age !== null, github = d.pulls !== null
  const prsKnown = github && !incompletePrs
  lines.push(`Tasks active: ${known && !activityMissing ? current.length : `unknown${current.length ? ` (${current.length} observed)` : ''}`}`, '', 'Work that stopped before it reached the live site (nearest to done first):')
  const row = (can: boolean, what: string, ids: readonly string[]) => lines.push(`  ${(can ? String(ids.length) : '?').padStart(3)}  ${what}${can && ids.length ? `: ${listed(ids)}` : ''}`)
  row(prsKnown && d.waiting !== null, `merged over ${QUIET_MIN} min ago, not live`, late.map(name))
  if (prsKnown && unplaced) lines.push(`       ${unplaced} commit(s) on main are not live and do not match a known merge SHA.`)
  row(prsKnown && known && !ownershipActivityMissing, `PR open, nobody on it for ${QUIET_MIN} min`, waitingOpen.map(name))
  row(prsKnown && known && !ownershipActivityMissing, `PR open after a failed check, nobody on it for ${QUIET_MIN} min`, redOpen.map(name))
  row(prsKnown && known, `PR open with no task in the last ${LONG_DAYS} days, quiet for ${QUIET_MIN} min`, nobody.map(name))
  row(known && !activityMissing, `started, no PR and no ending, quiet for ${QUIET_MIN} min`, stalled.map(t => t.id))
  row(prsKnown && known, 'PR closed without merging (its work may have shipped in another PR)', dropped.map(name))
  if (!github) lines.push('  GitHub could not be read in full, so what became of the PRs is unknown.')
  else if (!d.waiting) lines.push('  What is live could not be read, so merged work that is not live is unknown.')

  const table = (title: string, rows: [string, number][]) => {
    if (!rows.length) return
    lines.push('', title)
    for (const [k, n] of rows.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6)) lines.push(`  ${String(n).padStart(3)}  ${k}`)
  }
  table('Why tasks failed (tasks per cause):', [...causes].map(([k, v]) => [k, v.size]))
  table('Checks that failed most (different PR versions each failed on):', [...red.byCheck])
  table('Tools that returned an error (calls):', publicToolCounts(d.errors))
  if (stops.size) lines.push('', `Tasks stopped or redirected while they ran: ${stops.size}`)

  const topCause = [...causes].filter(([k, v]) => v.size > 1 && k !== NO_CAUSE && k !== OTHER_CAUSE).sort((a, b) => b[1].size - a[1].size)[0]
  const topCheck = [...red.byCheck].filter(([label, n]) => label !== OTHER_CHECK && n > 1).sort((a, b) => b[1] - a[1])[0]
  // One thing at a time, and finish before starting. Only Instinct reviews, merges and deploys (docs/PROCESS.md), so those steps are handed over.
  const step = waitingOpen.length ? `Get ${name(waitingOpen[0])} ready and hand it to Instinct for review, or say why it should not ship. Start nothing new before that.`
    : redOpen.length ? `A check failed on ${name(redOpen[0])} (${listed(red.heads.get(redOpen[0].number)!.checks)}). Fix it if it still fails, then hand the PR to Instinct for review. Start nothing new before that.`
    : nobody.length ? `Find out who owns ${name(nobody[0])}, and have them finish it or say why it should not ship.`
    : stalled.length ? `Ask ${stalled[0].id} what blocks it. Finish it, or end it with the reason.`
    : dropped.length ? `Check whether the work in ${name(dropped[0])} shipped elsewhere or was abandoned.`
    : topCause ? `Find what is behind "${topCause[0]}", which stopped ${topCause[1].size} tasks, and fix it once.`
    : topCheck ? `Find why ${topCheck[0]} failed on ${topCheck[1]} PR versions, and make agents run it before they push.`
    : null
  const next = !github || !d.waiting ? 'What is open or live could not be read. Fix that read first, then run this again.'
    : incompletePrs ? 'Incomplete pull request records leave the release or review status unknown. Repair that read first.'
    : late.length ? `Ask the release owner whether these merged changes require deployment: ${listed(late.map(name))}.`
    : unplaced ? `Ask the release owner whether the ${unplaced} unmatched commit(s) on main require deployment.`
    : age === null ? 'Check that agents still write to TrajectDB, then run this again. Take no other step from this page.'
    : activityMissing || ownershipActivityMissing ? 'Check the missing task activity in TrajectDB before assigning work.'
    : age > QUIET_MIN ? `Check that the agents run and still write to TrajectDB: the newest record is ${ago(age)} old.${step ? ` If they do: ${step}` : ''}`
    : step ?? 'No lost work is recorded. Take the next step from `npm run why`.'
  lines.push('', `Next: ${next}`)
  return lines.join('\n')
}

/** Pull requests as GitHub's own answers give them. */
export function pullsOf(answers: readonly unknown[]): Map<number | null, PullRequest | null> {
  const out = new Map<number | null, PullRequest | null>(), when = (v: unknown) => typeof v === 'string' ? Date.parse(v) : NaN
  for (const p of answers as { number?: unknown; state?: unknown; merged_at?: unknown; merge_commit_sha?: unknown; updated_at?: unknown }[]) {
    if (typeof p?.number !== 'number' || !Number.isSafeInteger(p.number) || p.number < 1) {
      if (p?.state === 'open') out.set(null, null)
      continue
    }
    const at = when(p.merged_at)
    const open = p.state === 'open' ? true : p.state === 'closed' ? false : null
    const updated = when(p.updated_at)
    out.set(p.number, {
      number: p.number, open,
      mergedAt: Number.isFinite(at) ? at : p.merged_at === null || open === true ? null : undefined,
      mergeCommit: typeof p.merge_commit_sha === 'string' && p.merge_commit_sha ? p.merge_commit_sha : null,
      updatedAt: Number.isFinite(updated) ? updated : null,
    })
  }
  return out
}
export const seenOf = (rows: readonly { task?: unknown; last?: unknown }[]) =>
  new Map(rows.filter(r => typeof r.task === 'string' && timeOf(r.last) > 0).map(r => [r.task as string, Math.floor(timeOf(r.last) / 1e6)]))
