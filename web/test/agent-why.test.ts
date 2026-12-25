// `npm run why -- --agents` (lib/evals/agent-why.ts, scripts/why.mts): work that stopped before the live site is named and comes before
// anything new, what could not be read is never shown as "none", and no message, address or path of an agent reaches the page.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { agentReport, causeOf, pullsOf, redChecks, seenOf, tasksOf, type Agents, type PullRequest } from '../lib/evals/agent-why.ts'
import type { SpanRow } from '../lib/evals/why.ts'

const NOW = Date.parse('2026-12-25T20:00:00Z'), MIN = 60_000
const at = (minutesAgo: number) => (NOW - minutesAgo * MIN) * 1e6
const ev = (run: string, name: string, minutesAgo: number, input: unknown = {}): SpanRow => ({ trace_id: 't', name, start_time: at(minutesAgo), attributes: { run, input: JSON.stringify(input), output: 'private words' } })
const opened = (run: string, prNumber: number, minutesAgo: number) => ev(run, 'pr_opened', minutesAgo, { prNumber, prUrl: 'https://example.test/x' })
const red = (prNumber: number, headSha: string, minutesAgo: number, ...names: string[]): SpanRow =>
  ev('DAZL-1', 'ci', minutesAgo, { ci: 'red', checks: { headSha, prNumber, items: [...names.map(name => ({ name, state: 'failure' })), { name: 'fine', state: 'success' }, { name: 'later', state: 'pending' }] } })
const pr = (number: number, o: Partial<PullRequest> = {}): [number, PullRequest] => [number, { number, open: false, mergedAt: null, mergeCommit: null, ...o }]
const report = (o: Partial<Agents>) => agentReport({ events: [], red: [], errors: new Map(), seen: new Map(), newest: NOW - 5 * MIN, pulls: new Map(), waiting: new Set(), now: NOW, hours: 48, project: 'DAZL', ...o })
const next = (text: string) => text.split('\n').at(-1)!
const line = (text: string, what: string) => text.split('\n').find(l => l.includes(what))?.trim()
const quiet = (...ids: string[]) => new Map(ids.map(id => [id, NOW - 90 * MIN]))

test('merged work that is not live comes first, but not while a deploy may still be running', () => {
  const events = [ev('DAZL-1', 'dispatched', 300), opened('DAZL-1', 10, 200), ev('DAZL-2', 'dispatched', 300), opened('DAZL-2', 11, 200)]
  const pulls = new Map([pr(10, { mergedAt: NOW - 90 * MIN, mergeCommit: 'aaa' }), pr(11, { open: true })])
  const text = report({ events, pulls, waiting: new Set(['aaa']), seen: quiet('DAZL-1', 'DAZL-2') })
  assert.equal(line(text, 'not live'), '1  merged over 60 min ago, not live: DAZL-1 (#10)')
  assert.match(next(text), /Deploy what is merged.*DAZL-1 \(#10\)/)
  const fresh = report({ events, pulls: new Map([pr(10, { mergedAt: NOW - 10 * MIN, mergeCommit: 'aaa' }), pr(11, { open: true })]), waiting: new Set(['aaa']), seen: quiet('DAZL-1', 'DAZL-2') })
  assert.equal(line(fresh, 'not live'), '0  merged over 60 min ago, not live')
  assert.match(next(fresh), /Finish DAZL-2 \(#11\)/)
  assert.match(line(report({ events, pulls, waiting: new Set(), seen: quiet('DAZL-1') }), 'not live')!, /^0 /)
})

test('an open PR nobody works on is named, and one still being worked on is left alone', () => {
  const events = [ev('DAZL-3', 'dispatched', 300), opened('DAZL-3', 12, 200)], pulls = new Map([pr(12, { open: true })])
  assert.match(next(report({ events, pulls, seen: quiet('DAZL-3') })), /Finish DAZL-3 \(#12\).*Start nothing new/)
  assert.match(next(report({ events, pulls, seen: new Map([['DAZL-3', NOW - 5 * MIN]]) })), /No lost work/)
  const failed = report({ events, pulls, red: [red(12, 'h1', 150, 'static-quality')], seen: quiet('DAZL-3') })
  assert.match(next(failed), /Finish DAZL-3 \(#12\): a check failed on it \(static-quality\)/)
  assert.match(next(report({ pulls })), /Decide on #12/)
})

test('every PR of a task is judged, and one PR of two tasks is judged once', () => {
  const events = [ev('DAZL-1', 'dispatched', 300), opened('DAZL-1', 10, 200), opened('DAZL-1', 11, 190), ev('DAZL-2', 'dispatched', 300), opened('DAZL-2', 11, 100)]
  const text = report({ events, pulls: new Map([pr(10, { open: true }), pr(11, { open: true })]), seen: quiet('DAZL-1', 'DAZL-2') })
  assert.equal(line(text, 'nobody on it'), '2  PR open, nobody on it for 60 min: DAZL-1 (#10), DAZL-2 (#11)')
})

test('a task that started and went quiet with no ending is stalled; one that ended is not; one started again is running', () => {
  const events = [ev('DAZL-4', 'dispatched', 300), ev('DAZL-5', 'dispatched', 300), ev('DAZL-5', 'status', 200, { status: 'done', reason: 'answered' }),
    ev('DAZL-6', 'dispatched', 300), ev('DAZL-6', 'status', 250, { status: 'dropped' }), ev('DAZL-6', 'dispatched', 200), ev('SCR-1', 'dispatched', 300)]
  const text = report({ events, seen: quiet('DAZL-4', 'DAZL-5', 'DAZL-6', 'SCR-1') })
  assert.equal(line(text, 'no ending'), '2  started, no PR and no ending, quiet for 60 min: DAZL-4, DAZL-6')
  assert.match(next(text), /Ask DAZL-4 what blocks it/)
})

test('a check is counted once per PR version, however often it was polled, and pending checks are not failures', () => {
  const rows = [red(12, 'h1', 50, 'static-quality', 'web-ci (run 1)'), red(12, 'h1', 49, 'static-quality', 'web-ci (run 1)'), red(12, 'h2', 30, 'static-quality', 'web-ci (run 2)')]
  assert.deepEqual([...redChecks(rows).byCheck], [['static-quality', 2], ['web-ci', 2]])
  assert.equal(redChecks(rows).heads.get(12)!.head, 'h2')
  assert.match(next(report({ red: rows })), /Find why static-quality failed on 2 PR versions/)
})

test('failures are grouped by cause, and nothing private in a message is printed', () => {
  assert.equal(causeOf('You have hit your usage limit. Try again in ~6389 min.'), causeOf('You have hit your usage limit. Try again in ~12 min.'))
  const cause = causeOf('could not open /Users/someone/key.pem at https://a.example/x?token=abc for me@example.com "Acme Dental" id 9f8e7d6c')
  assert.doesNotMatch(cause, /someone|token|example|Acme|9f8e/)
  assert.equal(causeOf(undefined), 'no message recorded')
  const events = ['DAZL-7', 'DAZL-8'].flatMap((id, i) => [ev(id, 'failed', 100, { error: `limit reached, wait ${i} min` }), ev(id, 'failed', 90, { error: `limit reached, wait ${i} min` })])
  const text = report({ events })
  assert.match(text, /2 {2}limit reached, wait # min/)
  assert.match(next(text), /Fix the cause that stopped 2 tasks/)
  assert.doesNotMatch(text, /private words/)
})

test('what could not be read is unknown and never leads to new work', () => {
  const events = [ev('DAZL-1', 'dispatched', 300), opened('DAZL-1', 10, 200)]
  const noGithub = report({ events, pulls: null, seen: quiet('DAZL-1') })
  assert.match(noGithub, /PRs merged: unknown/)
  assert.match(line(noGithub, 'PR open, nobody')!, /^\? /)
  assert.match(next(noGithub), /could not be read/)
  assert.match(next(report({ events, waiting: null })), /could not be read/)
  assert.match(next(report({ newest: null })), /records may have stopped/)
  assert.match(report({ newest: NOW - 70 * MIN }), /70 min ago\. The agents are idle, or their records no longer reach TrajectDB/)
})

test('GitHub and store rows are read as they come', () => {
  assert.deepEqual([...pullsOf([{ number: 5, state: 'closed', merged_at: '2026-12-25T19:00:00Z', merge_commit_sha: 'x' }, null, {}]).values()], [{ number: 5, open: false, mergedAt: Date.parse('2026-12-25T19:00:00Z'), mergeCommit: 'x' }])
  assert.deepEqual([...seenOf([{ task: 'DAZL-1', last: at(5) }, { task: null, last: 1 }]).keys()], ['DAZL-1'])
  assert.equal(tasksOf([ev('DAZL-1', 'pr_opened', 5, { prNumber: 3 })], 'DAZL').get('DAZL-1')!.prs.has(3), true)
})

async function run(args: string[], o: { github?: number } = {}) {
  const sha = 'a'.repeat(40), asked: string[] = [], now = Date.now()
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url === '/health') return void res.end(JSON.stringify({ commit: sha }))
    if (url.startsWith('/gh/')) {
      res.statusCode = o.github ?? 200
      return void res.end(JSON.stringify(url.includes('/compare/') ? { total_commits: 1, commits: [{ sha: 'm1' }] }
        : url.includes('page=1') ? [{ number: 10, state: 'closed', merged_at: new Date(now - 3 * 3_600_000).toISOString(), merge_commit_sha: 'm1' }] : []))
    }
    let body = ''
    req.on('data', c => { body += c }).on('end', () => {
      const { query } = JSON.parse(body) as { query: string }
      asked.push(query)
      const last = (now - 90 * MIN) * 1e6
      res.end(JSON.stringify({ rows: query.includes("'dispatched'") ? [{ trace_id: 't', name: 'pr_opened', start_time: last, attributes: { run: 'DAZL-1', input: '{"prNumber":10}' } }]
        : query.includes('GROUP BY attributes.run') ? [{ task: 'DAZL-1', last }] : query.includes("'ERROR'") ? [{ name: 'tool Bash', n: 4 }] : [] }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  try {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/why.mts', ...args], { env: { ...process.env, TRAJECTDB_URL: base, TRAJECTDB_KEY_FILE: '', DAZL_HEALTH_URL: `${base}/health`, DAZL_GITHUB_API: `${base}/gh`, GITHUB_TOKEN: '' } })
    let out = ''
    child.stdout.on('data', (c: Buffer) => { out += c })
    child.stderr.on('data', (c: Buffer) => { out += c })
    return { code: await new Promise<number | null>(r => child.on('close', r)), out, asked }
  } finally { server.close() }
}

test('npm run why -- --agents prints the page and only reads', async () => {
  const r = await run(['--agents'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /Agents: DAZL, last 48 h/)
  assert.match(r.out, /4 {2}tool Bash/)
  assert.match(r.out, /Next: Deploy what is merged.*DAZL-1 \(#10\)/)
  assert.ok(r.asked.length === 4 && r.asked.every(q => q.startsWith('SELECT ')))
  assert.match((await run(['--agents'], { github: 403 })).out, /GitHub could not be read/)
  for (const bad of [['--agents', '--hours', '0'], ['--agents', 'a search'], ['--hours', '5']]) assert.equal((await run(bad)).code, 2)
})
