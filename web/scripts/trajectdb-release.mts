// Records one release in TrajectDB as an experiment (AGENTS.md, "The loop": compare each release with the last). Three writes:
//   1. the loop's dataset (../../scoreboard/trace-loop.json): its requests, each keyed by the id every run of that request carries
//      (lib/evals/trajectdb.ts requestGroup). A version already stored is left as it is.
//   2. experiment release-<first 8 characters of the commit>: the commit, the dataset, and the TrajectDB trace of each of the
//      dataset's searches on that release, or "unknown" for a search with no run on it.
//   3. each found search's six scores (searchScores), tagged with the experiment and the search's dataset item, so
//      DIFF EXPERIMENTS 'release-<a>' VS 'release-<b>' METRIC 'ready_count' compares two releases.
// Recording a release again replaces its record: the experiment is stored by its id, and the scores of a run it no longer names
// are deleted.
// Reads scan_traces rows as JSON lines on standard input, as traces-to-trajectdb.mts does; copy the same rows there too, so each
// trace id names a stored trace:
//   <rows as JSON lines> | node --experimental-strip-types --no-warnings scripts/trajectdb-release.mts <commit>
// Only rows whose trace ran on that commit count, and of several runs of one request the latest. Nothing is sent from a trace but its
// scores and ids. TRAJECTDB_URL and TRAJECTDB_KEY_FILE as for the copy. Prints counts only; the exit status is 1 if a write failed,
// a row could not be read, or a search had no run on the release.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { requestGroup, searchScores, traceIdOf } from '../lib/evals/trajectdb.ts'
import type { Trace } from '../lib/evals/trace.ts'

const commit = (process.argv[2] ?? '').trim().toLowerCase()
if (!/^[0-9a-f]{8,40}$/.test(commit)) {
  console.error(JSON.stringify({ trajectdb_release: 'usage', error: 'commit_required' }))
  process.exit(2)
}
const base = (process.env.TRAJECTDB_URL || 'http://127.0.0.1:4318').replace(/\/$/, '')
const keyFile = process.env.TRAJECTDB_KEY_FILE
const key = keyFile ? readFileSync(keyFile, 'utf8').trim() : ''
const loop = JSON.parse(readFileSync(new URL('../../scoreboard/trace-loop.json', import.meta.url), 'utf8')) as { dataset: string; version: number; description: string; requests: string[] }
const items = loop.requests.map(request => ({ item_id: requestGroup(request)!, input: { request } }))

async function send(path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  })
}
async function post(path: string, body: unknown): Promise<number> {
  const response = await send(path, body)
  await response.body?.cancel().catch(() => {})
  return response.status
}
const fail = (step: string, status: number | string): never => {
  console.error(JSON.stringify({ trajectdb_release: 'send_failed', step, status }))
  process.exit(1)
}

const found = new Map<string, { trace: Trace; created: number }>()
let rows = 0, refused = 0
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue
  rows++
  try {
    const row = JSON.parse(line) as { created_at: number; trace: string | Trace }
    const trace = typeof row.trace === 'string' ? JSON.parse(row.trace) as Trace : row.trace
    if (!(trace.agent?.commit ?? '').toLowerCase().startsWith(commit)) continue
    const item = requestGroup(trace.input?.request ?? '')
    if (!item || !items.some(i => i.item_id === item)) continue
    const seen = found.get(item)
    if (!seen || row.created_at > seen.created) found.set(item, { trace, created: row.created_at })
  } catch { refused++ }
}

const experiment = `release-${commit.slice(0, 8)}`
const full = [...found.values()][0]?.trace.agent.commit ?? commit
try {
  const dataset = await post('/api/v1/datasets', { name: loop.dataset, version: loop.version, description: loop.description, items })
  // 409: this version is stored already, and a stored version never changes.
  if (dataset !== 409 && (dataset < 200 || dataset > 299)) fail('dataset', dataset)
  const searches = Object.fromEntries(items.map(i => [i.item_id, found.has(i.item_id) ? traceIdOf(found.get(i.item_id)!.trace.id) : 'unknown']))
  const registered = await post('/api/v1/experiments', {
    experiment_id: experiment, name: experiment, dataset_name: loop.dataset, dataset_version: loop.version,
    agent_name: 'dazl-scan', agent_version: full, config: { commit: full, searches },
  })
  if (registered < 200 || registered > 299) fail('experiment', registered)
  const scores = [...found].flatMap(([item, { trace }]) => Object.entries(searchScores(trace)).map(([name, value]) => ({
    score_id: `${experiment}:${item}:${name}`, trace_id: traceIdOf(trace.id), name, value, source: 'PROGRAMMATIC', experiment_id: experiment, dataset_item_id: item,
  })))
  // TrajectDB keeps a score per trace, so a release recorded again would keep the scores of a run it named before beside the newer
  // run's, and its comparisons would count both: those are deleted. The experiment's id is built from the checked hex commit, so it
  // is safe in the query.
  const read = await send('/api/v1/query', { query: `SELECT score_id, trace_id, name, dataset_item_id FROM scores WHERE experiment_id = '${experiment}'` })
  if (!read.ok) fail('stale_scores', read.status)
  const current = new Set(scores.map(s => s.trace_id))
  const stale = ((await read.json() as { rows?: { score_id: string; trace_id: string; name: string; dataset_item_id: string }[] }).rows ?? [])
    .filter(r => !current.has(r.trace_id))
    .map(r => ({ score_id: r.score_id, trace_id: r.trace_id, name: r.name, value: 'unknown', is_deleted: true, source: 'PROGRAMMATIC', experiment_id: experiment, dataset_item_id: r.dataset_item_id }))
  if (scores.length || stale.length) {
    const sent = await post('/api/v1/scores', { scores: [...stale, ...scores] })
    if (sent < 200 || sent > 299) fail('scores', sent)
  }
  const missing = items.length - found.size
  console.log(JSON.stringify({ trajectdb_release: 'done', experiment, rows, refused, searches: items.length, found: found.size, missing, scores: scores.length, replaced: stale.length }))
  if (missing || refused) process.exit(1)
} catch (error) {
  fail('request', error instanceof Error && /^[a-z ]{1,60}$/i.test(error.message) ? error.message : 'failed')
}
