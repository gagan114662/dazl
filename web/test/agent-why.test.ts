// `npm run why -- --agents` (lib/evals/agent-why.ts, scripts/why.mts): work that stopped before the live site is named and comes before
// anything new, what could not be read is never shown as "none", and no message, address or path of an agent reaches the page.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { agentReport, causeOf, MISTAKES, pullsOf, redChecks, repeatedMistakes, seenOf, tasksOf, toolErrors, type Agents, type PullRequest, type ToolError } from '../lib/evals/agent-why.ts'
import type { SpanRow } from '../lib/evals/why.ts'

const NOW = Date.parse('2026-12-25T20:00:00Z'), MIN = 60_000, HOUR = 60
const at = (minutesAgo: number) => (NOW - minutesAgo * MIN) * 1e6
const ev = (run: string, name: string, minutesAgo: number, input: unknown = {}): SpanRow => ({ trace_id: 't', name, start_time: at(minutesAgo), attributes: { run, input: JSON.stringify(input), output: 'private words' } })
const opened = (run: string, prNumber: number, minutesAgo: number) => ev(run, 'pr_opened', minutesAgo, { prNumber, prUrl: 'https://example.test/x' })
const red = (run: string, prNumber: number, headSha: string, minutesAgo: number, ...names: string[]): SpanRow =>
  ev(run, 'ci', minutesAgo, { ci: 'red', checks: { headSha, prNumber, items: [...names.map(name => ({ name, state: 'failure' })), { name: 'fine', state: 'success' }, { name: 'later', state: 'pending' }] } })
const pr = (number: number, o: Partial<PullRequest> = {}): [number, PullRequest] => [number, { number, open: false, mergedAt: null, mergeCommit: null, updatedAt: NOW - 90 * MIN, ...o }]
// DAZL-99 is another task that moved five minutes ago, so the records themselves are fresh
const ACTIVE: [string, number] = ['DAZL-99', NOW - 5 * MIN]
const quiet = (...ids: string[]) => new Map([ACTIVE, ...ids.map((id): [string, number] => [id, NOW - 90 * MIN])])
const report = (o: Partial<Agents>) => agentReport({ events: [], recent: [], errors: [], outside: 0, seen: new Map([ACTIVE]), pulls: new Map(), waiting: new Set(), now: NOW, hours: 48, project: 'DAZL', ...o })
const mistake = (text: string) => text.split('\n').at(-2)!
const next = (text: string) => text.split('\n').at(-1)!
const line = (text: string, what: string) => text.split('\n').find(l => l.includes(what))?.trim()

const failed = (task: string, name: string, output: string, minutesAgo: number): ToolError => ({ task, name, output, at: NOW - minutesAgo * MIN })
const NO_TOOL = '<tool_use_error>Error: No such tool available: infinitary-task-axi</tool_use_error>'
const after = (day: string, hours: number) => Date.parse(day) + hours * 3_600_000

// The loop ran four times and fixed nothing: unfinished work always came first, and there is always some.
test('a repeated mistake gets its own step, whatever work is unfinished', () => {
  const text = report({ pulls: new Map([pr(12, { open: true })]), errors: ['a1', 'b2', 'c3'].map(run => failed(run, 'tool Bash', 'Exit code 1\nschema 7 not found in /tmp/x1', 30)) })
  assert.match(next(text), /Find out who owns #12/)
  assert.match(mistake(text), /^Mistake to fix: Read an error nobody has named yet \(tool Bash, last in a1\)\. .* was made in 3 tasks\.$/)
  assert.match(text, /A report is not an end/)
  assert.doesNotMatch(text, /schema|\/tmp/, 'the output is compared, never printed')
  assert.equal(mistake(report({})), 'Mistake to fix: none was repeated.')
})

test('the real errors of December 25 and 26 have public labels in the report', () => {
  const real = [['tool infinitary-task-axi', NO_TOOL, 'an infinitary-…-axi command called as a tool instead of in the shell'],
    ['tool Agent', "Agent type 'reviewer-sonnet' not found. Available agents: claude, Explore", 'a reviewer-… agent asked for in a session that does not have it'],
    ['tool Bash', 'Exit code 1\nnone of the git remotes configured for this repository point to a known GitHub host. To tell gh', 'gh run without naming the repository'],
    ['tool Bash', 'Exit code 1\nTrajectDB could not be read (HTTP 401).', 'npm run why without the trace key']]
  for (const [name, output, label] of real) {
    const text = report({ errors: [failed('DAZL-1', name, output, 1), failed('DAZL-2', name, output, 2)] })
    assert.match(line(text, label) ?? '', /^2 {4}2 {2}\S+ (?:min|h) ago {2}/)
  }
})

test('a fix on its way is not asked for twice; a mistake seen after its day came back and is first, even once', () => {
  const day = MISTAKES[0].zeroFrom!, errors = (now: number, ...hoursAgo: number[]) => hoursAgo.map((h, i) => ({ task: `DAZL-${i}`, name: 'tool infinitary-task-axi', output: NO_TOOL, at: now - h * 3_600_000 }))
  const other = (now: number) => ['x', 'y', 'z'].map(task => ({ task, name: 'tool Bash', output: 'Exit code 2\nno such option', at: now - 3_600_000 }))
  const before = after(day, -1), then = after(day, 10)
  const deferred = report({ now: before, errors: errors(before, 2, 3) })
  assert.match(deferred, /a fix is on its way to the agents/)
  assert.equal(mistake(deferred), 'Mistake to fix: Repeated mistakes are deferred until their fixes reach the agents.')
  assert.deepEqual(repeatedMistakes([...errors(before, 2, 3), ...other(before)], before).map(m => [m.waiting, m.back, m.tasks]), [[false, false, 3], [true, false, 2]])
  assert.deepEqual(repeatedMistakes([...errors(then, 2, 20, 30), ...other(then)], then).map(m => [m.back, m.calls]), [[true, 1], [false, 3]], 'calls from before the day do not count')
  assert.deepEqual(repeatedMistakes(errors(then, 20, 30), then), [], 'a fix that worked leaves the page')
})

test('calls count for the task that shares their trace: a restarted task is one, another project and an unknown session are none', () => {
  const row = (trace_id: string, run: string): SpanRow => ({ trace_id, name: 'tool infinitary-task-axi', start_time: at(5), attributes: { run, output: NO_TOOL } })
  const events: SpanRow[] = [{ ...ev('DAZL-1', 'dispatched', 90), trace_id: 'one' }, { ...ev('DAZL-1', 'dispatched', 60), trace_id: 'again' }, { ...ev('DAZL-2', 'dispatched', 60), trace_id: 'two' }, { ...ev('SCR-9', 'dispatched', 60), trace_id: 'scr' }]
  const errors = (...rows: SpanRow[]) => toolErrors(rows, events, 'DAZL')
  assert.deepEqual(errors(row('one', 'aa'), row('scr', 'bb'), row('gone', 'cc')).map(e => e.task), ['DAZL-1', null, null])
  assert.deepEqual(repeatedMistakes(errors(row('one', 'aa'), row('again', 'bb'), row('scr', 'cc'), row('gone', 'dd')), NOW), [], 'one task, however often it was started')
  assert.deepEqual(repeatedMistakes(errors(row('one', 'aa'), row('two', 'bb')), NOW).map(m => m.tasks), [2])
  assert.match(report({ errors: errors(row('scr', 'cc'), row('gone', 'dd')) }), /2 more failed call\(s\) match no DAZL task on record/)
})

test('two error codes are two causes', () => {
  const http = (task: string, code: number) => failed(task, 'tool Bash', `Exit code 1\nError: HTTP ${code} after ${code * 7} ms`, 5)
  assert.deepEqual(repeatedMistakes([http('a', 429), http('b', 500)], NOW), [])
  assert.deepEqual(repeatedMistakes([http('a', 429), http('b', 429)], NOW).map(m => m.tasks), [2])
})

test('#2732 review: npm log footers do not collapse different missing scripts', () => {
  const npm = (task: string, command: string) => failed(task, 'tool Bash', `Exit code 1\nnpm error Missing script: "${command}"\nnpm error\nnpm error To see a list of scripts, run:\nnpm error   npm run\nnpm error A complete log of this run can be found in: /tmp/npm-debug.log`, 5)
  const release = npm('DAZL-1', 'test:smoke:release-checks')
  assert.deepEqual(repeatedMistakes([release, npm('DAZL-2', 'why:customers')], NOW), [])
  assert.deepEqual(repeatedMistakes([release, npm('DAZL-2', 'test:smoke:release-checks')], NOW).map(m => m.tasks), [2])
})

test('#2732 review: generic command failures preserve the specific diagnostic', () => {
  const diagnostic = (task: string, module: string, exit = '') =>
    failed(task, 'tool Bash', `${exit}Error: command failed\nerror TS2307: Cannot find module '${module}'\nError: command failed`, 5)
  const first = diagnostic('DAZL-1', 'fixture-alpha', 'Exit code 2\n')
  assert.deepEqual(repeatedMistakes([first, diagnostic('DAZL-2', 'fixture-beta')], NOW), [])
  assert.deepEqual(repeatedMistakes([first, diagnostic('DAZL-2', 'fixture-alpha')], NOW).map(m => m.tasks), [2])
})

test('#2732 prep review: a shared Python traceback frame does not merge different exceptions', () => {
  const urllib = (task: string, reason: string) => failed(task, 'tool Bash', `Exit code 1\nTraceback (most recent call last):\n  File "/usr/lib/python3.12/urllib/request.py", line 1347, in do_open\n    raise URLError(err)\nurllib.error.URLError: <urlopen error ${reason}>`, 5)
  const refused = urllib('DAZL-1', '[Errno 111] Connection refused')
  assert.deepEqual(repeatedMistakes([refused, urllib('DAZL-2', '[Errno -2] Name or service not known')], NOW), [])
  assert.deepEqual(repeatedMistakes([refused, urllib('DAZL-2', '[Errno 111] Connection refused')], NOW).map(m => m.tasks), [2])
})

test('a call the app or the owner stopped, and an error of one task, are not repeated mistakes', () => {
  const stopped = ["The user doesn't want to proceed with this tool use.", 'PreToolUse:Bash hook error: Infinitary stopped this turn at a safe point']
  assert.deepEqual(repeatedMistakes([...stopped.flatMap(o => ['a', 'b'].map(run => failed(run, 'tool Bash', o, 5))), ...['a', 'b'].map(run => failed(run, 'tool Bash', 'Exit code 1\nAGENTS.md', 5)), failed('a', 'tool Bash', 'Exit code 1\nfatal error: x', 5), failed('a', 'tool Bash', 'Exit code 1\nfatal error: x', 6)], NOW), [])
})

test('merged work that is not live comes first, however old its task, but not while a deploy may still be running', () => {
  const pulls = new Map([pr(10, { mergedAt: NOW - 90 * MIN, mergeCommit: 'aaa' }), pr(11, { open: true })])
  const events = [opened('DAZL-1', 10, 200), opened('DAZL-2', 11, 200)], seen = quiet('DAZL-1', 'DAZL-2')
  const text = report({ events, pulls, waiting: new Set(['aaa']), seen })
  assert.equal(line(text, 'not live'), '1  merged over 60 min ago, not live: DAZL-1 (#10)')
  assert.match(next(text), /Ask the lead agent whether these merged changes require deployment.*DAZL-1 \(#10\)/)
  // no agent row at all: GitHub and the live site are enough to know this one
  const alone = report({ pulls, waiting: new Set(['aaa']), seen: new Map() })
  assert.match(next(alone), /Ask the lead agent.*deployment: #10\./)
  const fresh = report({ events, pulls: new Map([pr(10, { mergedAt: NOW - 10 * MIN, mergeCommit: 'aaa' }), pr(11, { open: true })]), waiting: new Set(['aaa']), seen })
  assert.equal(line(fresh, 'not live'), '0  merged over 60 min ago, not live')
  assert.match(next(fresh), /Get DAZL-2 \(#11\) ready/)
  assert.match(line(report({ events, pulls, seen }), 'not live')!, /^0 /)
})

test('an open PR nobody works on is named; one still worked on is left alone, however long ago it was opened', () => {
  const events = [ev('DAZL-3', 'dispatched', 80 * HOUR), opened('DAZL-3', 12, 72 * HOUR)], pulls = new Map([pr(12, { open: true })])
  assert.match(next(report({ events, pulls, seen: quiet('DAZL-3') })), /Get DAZL-3 \(#12\) ready and hand it to the lead agent.*Start nothing new/)
  assert.match(next(report({ events, pulls, seen: new Map([['DAZL-3', NOW - 2 * MIN]]) })), /No lost work/)
  const failed = report({ events, pulls, recent: [red('DAZL-3', 12, 'h1', 150, 'static-quality')], seen: quiet('DAZL-3') })
  assert.match(next(failed), /A check failed on DAZL-3 \(#12\) \(static-quality\)/)
  // another project's red row for its own PR of the same number says nothing about this one
  assert.doesNotMatch(report({ events, pulls, recent: [red('SCR-1', 12, 'h1', 150, 'scr-build')], seen: quiet('DAZL-3') }), /scr-build/)
})

test('an open PR with no task on record is asked about once it is quiet, never closed', () => {
  assert.match(next(report({ pulls: new Map([pr(12, { open: true })]) })), /Find out who owns #12/)
  assert.match(next(report({ pulls: new Map([pr(12, { open: true, updatedAt: NOW - 3 * MIN })]) })), /No lost work/)
})

test('work on main that is not live and matches no PR is said, not counted as none', () => {
  const text = report({ waiting: new Set(['zzz']), pulls: new Map([pr(10, { mergedAt: NOW - 90 * MIN, mergeCommit: 'aaa' })]) })
  assert.match(text, /1 commit.*on main are not live and do not match a known merge SHA/)
  assert.match(next(text), /Ask the lead agent whether the 1 unmatched commit/)
})

test('release triage keeps unmatched commits visible beside a known merge and leaves deployment to the owner', () => {
  const text = report({ waiting: new Set(['known-sha', 'other-sha']), pulls: new Map([pr(10, { mergedAt: NOW - 90 * MIN, mergeCommit: 'known-sha' })]) })
  assert.match(text, /1 commit.*on main.*do not match.*known merge/)
  assert.match(next(text), /lead agent.*whether.*deployment/)
  assert.doesNotMatch(next(text), /to deploy/)
})

test('closed unmerged work has a next step, and resumed work can go quiet after a historical PR', () => {
  const events = [ev('DAZL-4', 'dispatched', 300), opened('DAZL-4', 10, 290), ev('DAZL-4', 'merged', 280), ev('DAZL-4', 'dispatched', 120)]
  const closed = report({ events: [opened('DAZL-4', 11, 200)], pulls: new Map([pr(11)]), seen: quiet('DAZL-4') })
  assert.match(next(closed), /Check whether.*#11.*shipped elsewhere or was abandoned/)
  const resumed = report({ events, pulls: new Map([pr(10, { mergedAt: NOW - 280 * MIN, mergeCommit: 'old' })]), seen: quiet('DAZL-4') })
  assert.match(next(resumed), /Ask DAZL-4 what blocks it/)
})

test('fresh observations count without lifecycle rows and do not mask missing task activity', () => {
  assert.match(report({}), /Tasks active: 1/)
  const text = report({ events: [ev('DAZL-4', 'dispatched', 100)], seen: new Map([ACTIVE]) })
  assert.match(text, /Tasks active: unknown \(1 observed\)/)
  assert.match(line(text, 'no ending')!, /^\? /)
  assert.match(next(text), /missing task activity/)
})

test('incomplete PR records stay unknown and do not authorize a recommendation', () => {
  const pulls = pullsOf([{ number: 10, state: 'closed' }, { number: 11, updated_at: '2026-12-25T19:00:00Z' }])
  assert.equal(pulls.get(10)?.updatedAt, null)
  assert.equal(pulls.get(10)?.mergedAt, undefined)
  assert.equal(pulls.get(11)?.open, null)
  assert.match(next(report({ pulls, events: [opened('DAZL-4', 10, 200)], seen: quiet('DAZL-4') })), /Incomplete pull request records/)
})

test('no step ever tells an agent to merge or deploy by itself', () => {
  const events = [opened('DAZL-1', 10, 200), ev('DAZL-4', 'dispatched', 300)], seen = quiet('DAZL-1', 'DAZL-4')
  for (const text of [report({ events, seen, pulls: new Map([pr(10, { mergedAt: NOW - 90 * MIN, mergeCommit: 'a' })]), waiting: new Set(['a']) }), report({ events, seen, pulls: new Map([pr(10, { open: true })]) }), report({ events, seen })])
    assert.doesNotMatch(next(text), /merge it|Next: Deploy|close it/)
})

test('a task that started and went quiet with no ending is stalled, even days ago; one that ended is not; one started again is running', () => {
  const events = [ev('DAZL-4', 'dispatched', 72 * HOUR), ev('DAZL-5', 'dispatched', 300), ev('DAZL-5', 'status', 200, { status: 'done', reason: 'answered' }),
    ev('DAZL-6', 'dispatched', 300), ev('DAZL-6', 'status', 250, { status: 'dropped' }), ev('DAZL-6', 'dispatched', 200), ev('SCR-1', 'dispatched', 300)]
  const text = report({ events, seen: quiet('DAZL-4', 'DAZL-5', 'DAZL-6', 'SCR-1') })
  assert.equal(line(text, 'no ending'), '2  started, no PR and no ending, quiet for 60 min: DAZL-4, DAZL-6')
  assert.match(next(text), /Ask DAZL-4 what blocks it/)
})

test('a task the host closed after it failed has ended; a failed turn it can resume has not', () => {
  const events = [ev('DAZL-7', 'dispatched', 300), ev('DAZL-7', 'failed', 250, { status: 'dropped', reason: 'failed', error: 'private words' }),
    ev('DAZL-8', 'dispatched', 300), ev('DAZL-8', 'failed', 250, { error: 'usage limit' })]
  assert.equal(tasksOf(events, 'DAZL').get('DAZL-7')?.ended, true)
  assert.equal(tasksOf(events, 'DAZL').get('DAZL-8')?.ended, false)
  const text = report({ events, seen: quiet('DAZL-7', 'DAZL-8') })
  assert.equal(line(text, 'no ending'), '1  started, no PR and no ending, quiet for 60 min: DAZL-8')
  assert.match(next(text), /Ask DAZL-8 what blocks it/)
})

test('every PR of a task is judged, and one PR of two tasks is judged once', () => {
  const events = [opened('DAZL-1', 10, 200), opened('DAZL-1', 11, 190), opened('DAZL-2', 11, 100)]
  const text = report({ events, pulls: new Map([pr(10, { open: true }), pr(11, { open: true })]), seen: quiet('DAZL-1', 'DAZL-2') })
  assert.equal(line(text, 'nobody on it'), '2  PR open, nobody on it for 60 min: DAZL-1 (#10), DAZL-2 (#11)')
})

test('a check is counted once per PR version, however often it was polled, and pending checks are not failures', () => {
  const rows = [red('DAZL-1', 12, 'h1', 50, 'static-quality', 'web-ci (run 1)'), red('DAZL-1', 12, 'h1', 49, 'static-quality', 'web-ci (run 1)'), red('DAZL-1', 12, 'h2', 30, 'static-quality', 'web-ci (run 2)')]
  assert.deepEqual([...redChecks(rows, 'DAZL').byCheck], [['static-quality', 2], ['web-ci', 2]])
  assert.match(mistake(report({ recent: rows })), /Find why static-quality failed on 2 PR versions/)
})

test('#2712 review: a recurring public test-postgres failure keeps its label and next action', () => {
  const text = report({ recent: [red('DAZL-1', 19, 'head-a', 10, 'test-postgres (run 100)'), red('DAZL-1', 19, 'head-b', 11, 'test-postgres (run 101)')] })
  assert.equal(line(text, 'test-postgres'), '2  test-postgres')
  assert.match(mistake(text), /Find why test-postgres failed on 2 PR versions/)
})

test('unrecognized trace labels are grouped without reading out their text', () => {
  const recent = [red('DAZL-1', 12, 'h1', 50, 'static-quality', 'fixture-internal-check-label'), red('DAZL-1', 12, 'h2', 40, 'fixture-internal-check-two')]
  const text = report({ recent, errors: [['tool Bash', 1], ['fixture-internal-tool-label', 2], ['fixture-internal-tool-two', 3]].flatMap(([name, n]) => Array.from({ length: n as number }, () => failed('a', name as string, 'x', 5))) })
  assert.doesNotMatch(text, /fixture-internal/)
  assert.match(text, /2 {2}other check/)
  assert.match(text, /5 {2}other tool/)
  assert.doesNotMatch(mistake(text), /Find why other check/)
})

test('a failure prints a fixed label only, whatever its message holds', () => {
  const secret = ['token ghp_abcdefghijklmnopqrstuv', 'Bearer sk-ant-api-AbCdEfGh-IjKlMnOp', 'db-primary.internal.acme.example', 'C:\\Users\\jane\\secrets.txt', '/Users/Jane Smith/dazl/.env', 'Jane Doe asked me to stop emailing Acme Dental']
  const text = report({ recent: secret.map((error, i) => ev(`DAZL-${i}`, 'failed', 60, { error })) })
  assert.doesNotMatch(text, /ghp_|sk-ant|acme|jane|smith|Users|private words/i)
  assert.equal(causeOf('You have hit your usage limit (pro plan). Try again in ~6389 min.'), 'usage limit reached')
  assert.equal(causeOf(undefined), 'no message recorded')
  for (const other of ['logging failed', 'prompt is too long: 9 tokens', 'no such file token.json']) assert.match(causeOf(other), /^another cause/)
  assert.equal(causeOf('expired token'), 'sign-in or key refused')
  // two unlike failures are not one cause to fix
  assert.doesNotMatch(mistake(report({ recent: ['schema mismatch', 'patch did not apply'].map((error, i) => ev(`DAZL-${i}`, 'failed', 9, { error })) })), /stopped 2 tasks/)
  const twice = ['DAZL-7', 'DAZL-7', 'DAZL-8'].map(id => ev(id, 'failed', 90, { error: 'usage limit' }))
  assert.match(mistake(report({ recent: twice })), /"usage limit reached", which stopped 2 tasks/)
})

test('what could not be read is unknown and never leads to new work', () => {
  const events = [ev('DAZL-1', 'dispatched', 300), opened('DAZL-1', 10, 200)], pulls = new Map([pr(12, { open: true })])
  const noGithub = report({ events, pulls: null, seen: quiet('DAZL-1') })
  assert.match(line(noGithub, 'PR open, nobody')!, /^\? /)
  assert.match(next(noGithub), /could not be read/)
  assert.match(next(report({ events, waiting: null })), /could not be read/)
  const silent = report({ pulls, seen: new Map([['SCR-1', NOW]]) })
  assert.match(silent, /Tasks active: unknown/)
  assert.match(line(silent, 'no task in the last')!, /^\? /)
  assert.match(next(silent), /still write to TrajectDB.*Take no other step/)
  assert.match(next(report({ events: [opened('DAZL-1', 12, 400)], pulls, seen: new Map([['DAZL-1', NOW - 300 * MIN]]) })), /Check that the agents run.*5 h old\. If they do: Get DAZL-1/)
})

test('GitHub and store rows are read as they come, with times as numbers or dates', () => {
  assert.deepEqual([...pullsOf([{ number: 5, state: 'closed', merged_at: '2026-12-25T19:00:00Z', merge_commit_sha: 'x', updated_at: '2026-12-25T19:30:00Z' }, null, {}]).values()],
    [{ number: 5, open: false, mergedAt: Date.parse('2026-12-25T19:00:00Z'), mergeCommit: 'x', updatedAt: Date.parse('2026-12-25T19:30:00Z') }])
  assert.deepEqual([...seenOf([{ task: 'DAZL-1', last: '2026-12-25T19:00:00Z' }, { task: 'DAZL-2', last: at(60) }, { task: null, last: 1 }]).values()], [NOW - 60 * MIN, NOW - 60 * MIN])
  const dated = [{ ...ev('DAZL-1', 'status', 0, { status: 'done' }), start_time: '2026-12-25T19:00:00Z' }, { ...ev('DAZL-1', 'dispatched', 0), start_time: '2026-12-25T18:00:00Z' }]
  assert.equal(tasksOf(dated, 'DAZL').get('DAZL-1')!.ended, true)
})

async function run(args: string[], o: { github?: number; endless?: boolean; missingPrNumber?: boolean; closed?: 'two-pages' | 'failed' | 'endless'; queryFailure?: 'bad-json' | 'http' | 'tool-http' | 401 | 403; noisyToolStore?: boolean; env?: Record<string, string> } = {}) {
  const sha = 'a'.repeat(40), tokens: unknown[] = [], now = Date.now()
  let writes = 0
  const trace = (id: number) => id.toString(16).padStart(32, '0')
  const last = (now - 90 * MIN) * 1e6
  const ghFailure = 'Exit code 1\nnone of the git remotes configured for this repository point to a known GitHub host. fixture-private-output'
  const localErrors = Array.from({ length: 4 }, (_, i) => ({ name: 'tool Bash', start_time: last, run: `5ade5d7${i}`, trace_id: trace(1 + i % 2), output: ghFailure }))
  const toolReads: { rows: number; outputs: number }[] = []
  const metadataReads: { activity: boolean; outside: number; outputs: number }[] = []
  // DAZL-2 is a task the host closed after it failed.
  const events = [{ name: 'pr_opened', run: 'DAZL-1', input: '{"prNumber":10}' }, { name: 'dispatched', run: 'DAZL-2', input: '{}' }, { name: 'failed', run: 'DAZL-2', input: '{"status":"dropped"}' }]
    .map(e => ({ ...e, trace_id: trace(e.run === 'DAZL-1' ? 1 : 2), start_time: last }))
  const db = o.noisyToolStore ? new (await import('better-sqlite3')).default(':memory:') : null
  db?.exec('CREATE TABLE spans (trace_id TEXT, name TEXT, start_time REAL, run TEXT, input TEXT, output TEXT, agent_name TEXT, status TEXT)')
  const insertTool = db?.prepare("INSERT INTO spans VALUES (?, 'tool Bash', ?, ?, NULL, ?, 'infinitary-agents', 'ERROR')")
  if (db && insertTool) {
    const insertEvent = db.prepare("INSERT INTO spans VALUES (?, ?, ?, ?, ?, 'fixture-private-event', 'infinitary-agents', 'OK')")
    db.transaction(() => {
      for (const row of events) insertEvent.run(row.trace_id, row.name, row.start_time, row.run, row.input)
      insertEvent.run(trace(3), 'dispatched', last, 'SCR-9', '{}')
      insertEvent.run(trace(3), 'failed', last, 'SCR-9', '{"status":"dropped"}')
      for (const row of localErrors) insertTool.run(row.trace_id, row.start_time, row.run, row.output)
      for (let i = 0; i < 10_000; i++) insertTool.run(trace(3), last + MIN * 1e6, 'unrelated-session', 'fixture-private-unrelated-project')
      insertTool.run(trace(3), last, null, 'fixture-private-without-run')
    })()
  }
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url === '/health') return void res.end(JSON.stringify({ commit: sha }))
    if (url.startsWith('/gh/')) {
      res.statusCode = o.github ?? 200
      tokens.push(req.headers.authorization)
      const page = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1)
      if (url.includes('/compare/')) return void res.end(JSON.stringify({ commits: page === 1 && !o.missingPrNumber ? [{ sha: 'm1' }] : [] }))
      if (o.missingPrNumber) return void res.end(JSON.stringify(url.includes('state=open')
        ? [{ state: 'open', updated_at: new Date(now - 90 * MIN).toISOString(), merged_at: null }]
        : []))
      // more than one page of open PRs: the oldest must not fall off
      if (url.includes('state=open')) return void res.end(JSON.stringify(Array.from({ length: page === 1 ? 100 : o.endless ? 100 : 1 }, (_, i) => ({ number: 1000 * page + i, state: 'open', updated_at: new Date(now).toISOString() }))))
      if (o.closed && (page === 1 || o.closed === 'endless')) {
        return void res.end(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({
          number: page * 100 + i, state: 'closed', merged_at: null, updated_at: new Date(now).toISOString(),
        }))))
      }
      if (o.closed === 'failed') {
        res.statusCode = 503
        return void res.end('{}')
      }
      return void res.end(JSON.stringify([{ number: 10, state: 'closed', merged_at: new Date(now - 3 * 3_600_000).toISOString(), merge_commit_sha: 'm1', updated_at: new Date(now).toISOString() }]))
    }
    let body = ''
    req.on('data', c => { body += c }).on('end', () => {
      const { query } = JSON.parse(body) as { query: string }
      if (!/^SELECT\b/i.test(query)) { writes++; res.statusCode = 405; return void res.end('{}') }
      if (o.queryFailure === 'bad-json') return void res.end('fixture-private-response')
      if (typeof o.queryFailure === 'number') { res.statusCode = o.queryFailure; return void res.end('fixture-private-response') }
      if (o.queryFailure === 'http' || (o.queryFailure === 'tool-http' && query.includes("status = 'ERROR'"))) {
        res.statusCode = 503
        return void res.end('fixture-private-response')
      }
      const tools = query.includes("status = 'ERROR'")
      // SQLite evaluates the real predicates and projections using columns for TrajectDB's span attributes.
      const rows = db ? db.prepare(query.replace(/attributes\.(run|input|output)\b/g, '$1')).all() as Record<string, unknown>[]
        : tools ? (query.includes('count(*)') ? [{ calls: 0 }] : localErrors)
        : query.includes("'dispatched'") ? events.filter(e => query.includes(`'${e.name}'`))
        : query.includes('GROUP BY attributes.run') ? [{ task: 'DAZL-1', last }, { task: 'DAZL-2', last: o.missingPrNumber ? (now - 5 * MIN) * 1e6 : last }] : []
      const outputs = rows.filter(row => 'output' in row).length
      if (tools) {
        // Model a late arrival whose event time is already inside the same window.
        if (outputs && toolReads.length === 0) insertTool?.run(trace(2), last, 'late-linked-session', ghFailure)
        toolReads.push({ rows: rows.length, outputs })
      } else if (db) {
        const activity = rows.some(row => 'task' in row)
        metadataReads.push({ activity, outside: rows.filter(row => !String('task' in row ? row.task : 'run' in row ? row.run : '').startsWith('DAZL-')).length, outputs })
      }
      res.end(JSON.stringify({ rows }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/why.mts', ...args], { env: { ...process.env, TRAJECTDB_URL: base, TRAJECTDB_KEY_FILE: '', DAZL_HEALTH_URL: `${base}/health`, DAZL_GITHUB_API: `${base}/gh`, GITHUB_TOKEN: 'never-sent', ...o.env } })
    let out = ''
    child.stdout.on('data', (c: Buffer) => { out += c })
    child.stderr.on('data', (c: Buffer) => { out += c })
    return { code: await new Promise<number | null>(r => child.on('close', r)), out, writes, tokens, toolReads, metadataReads }
  } finally { server.close(); db?.close() }
}

test('trace read failures expose no response content or connection details', async () => {
  for (const args of [['--agents'], []]) {
    const malformed = await run(args, { queryFailure: 'bad-json' })
    assert.equal(malformed.code, 1)
    assert.equal(malformed.out.trim(), 'TrajectDB could not be read.')
    const unavailable = await run(args, { queryFailure: 'http' })
    assert.equal(unavailable.code, 1)
    assert.equal(unavailable.out.trim(), 'TrajectDB could not be read (HTTP 503).')
  }
})

test('#2732 review: scope payloads and keep a late linked arrival out of the unlinked count', async () => {
  const r = await run(['--agents'], { noisyToolStore: true })
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(r.toolReads, [{ rows: 4, outputs: 4 }, { rows: 1, outputs: 0 }])
  assert.match(r.out, /10001 more failed call\(s\) match no DAZL task/)
  assert.match(r.out, /4 {4}2 {2}\S+ (?:min|h) ago {2}gh run without naming the repository/)
  assert.doesNotMatch(r.out, /fixture-private|diagnostics could not be read/)
  assert.ok(r.metadataReads.some(read => read.activity), 'activity was read')
  assert.ok(r.metadataReads.some(read => !read.activity), 'lifecycle events were read')
  assert.ok(r.metadataReads.every(read => read.outside === 0 && read.outputs === 0), 'lifecycle and activity reads return project metadata only')
})

test('#2732 review: a refused trace key tells the operator where to find the fix', async () => {
  for (const status of [401, 403] as const) {
    const r = await run(['--agents'], { queryFailure: status })
    assert.equal(r.code, 1, r.out)
    assert.equal(r.out.trim(), `TrajectDB could not be read (HTTP ${status}). The trace key is missing or refused: AGENTS.md, "Commands that fail in the app".`)
  }
})

test('#2732 review: failed tool diagnostics leave the work triage available and unknown mistakes visible', async () => {
  const r = await run(['--agents'], { queryFailure: 'tool-http' })
  assert.equal(r.code, 0, r.out)
  assert.match(mistake(r.out.trim()), /tool-call mistakes are unknown/i)
  assert.match(next(r.out.trim()), /Ask the lead agent.*deployment.*DAZL-1 \(#10\)/)
  assert.doesNotMatch(r.out, /fixture-private-response|none was repeated/)
})

test('npm run why -- --agents finds an unreleased merge on the second closed PR page', async () => {
  const r = await run(['--agents'], { closed: 'two-pages' })
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Next: Ask the lead agent.*deployment.*DAZL-1 \(#10\)/)
})

test('#2712 review: npm run why -- --agents reports unknown for a quiet open PR without a number', async () => {
  const r = await run(['--agents'], { missingPrNumber: true })
  assert.equal(r.code, 0, r.out)
  assert.deepEqual([line(r.out, 'PR open with no task'), next(r.out.trim())], [
    '?  PR open with no task in the last 30 days, quiet for 60 min',
    'Next: Incomplete pull request records leave the release or review status unknown. Repair that read first.',
  ])
})

test('npm run why -- --agents reports unknown when closed PR pages fail or hit the cap', async () => {
  for (const closed of ['failed', 'endless'] as const) {
    const r = await run(['--agents'], { closed })
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /GitHub could not be read in full/)
    assert.doesNotMatch(r.out, /No lost work is recorded/)
  }
})

test('npm run why -- --agents prints the page and only reads', async () => {
  const r = await run(['--agents'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Agents: DAZL, last 48 h/)
  assert.match(r.out, /4 {2}tool Bash/)
  assert.match(r.out, /4 {4}2 {2}\S+ (?:min|h) ago {2}gh run without naming the repository/)
  assert.doesNotMatch(r.out, /fixture-private-output/)
  assert.match(r.out, /Next: Ask the lead agent.*deployment.*DAZL-1 \(#10\)/)
  assert.match(r.out, /\n {4}0 {2}started, no PR and no ending/)
  assert.equal(r.writes, 0)
  assert.ok(r.tokens.length > 0 && r.tokens.every(t => t === undefined), 'the token goes to GitHub only')
  assert.match((await run(['--agents'], { endless: true })).out, /GitHub could not be read in full/)
  assert.equal((await run(['--agents'], { env: { DAZL_AGENT_PROJECT: "X' OR 1" } })).code, 2)
  assert.match((await run(['--agents'], { github: 403 })).out, /GitHub could not be read/)
  for (const bad of [['--agents', '--hours', '0'], ['--agents', 'a search'], ['--hours', '5']]) assert.equal((await run(bad)).code, 2)
})
