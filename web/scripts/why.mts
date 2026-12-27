// npm run why: prints why the leads of the loop's search are not Ready yet, from TrajectDB (lib/evals/why.ts). Read-only.
//   npm run why                              the first search of scoreboard/trace-loop.json, on its newest recorded release
//   npm run why -- "<search>"                another recorded search, worded as it was run
//   npm run why -- --release <commit>        an earlier release
//   npm run why -- --agents [--hours 48]     where the agents that build dazl lose work, and the mistakes they repeat (lib/evals/agent-why.ts), with DAZL_AGENT_REPO
//                                            (default gagan114662/dazl), DAZL_AGENT_PROJECT (default DAZL) and an optional GITHUB_TOKEN
// Run it where TrajectDB is. TRAJECTDB_URL (default http://127.0.0.1:4318) and TRAJECTDB_KEY_FILE as for traces-to-trajectdb.mts;
// DAZL_HEALTH_URL is where the live commit is read. Exit status 1 means a required trace read failed or there is no recorded search.
// With --agents, unavailable tool diagnostics are marked unknown and exit status stays 0 if the work triage is still available.
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { agentReport, LONG_DAYS, pullsOf, seenOf, toolErrors } from '../lib/evals/agent-why.ts'
import { requestGroup } from '../lib/evals/trajectdb.ts'
import { reasonsOf, releasesOf, runsOf, whyReport, withoutRise, type SpanRow } from '../lib/evals/why.ts'

const stop = (message: string, code: number): never => { console.error(message); process.exit(code) }
const usage = 'usage: npm run why -- ["<search>"] [--release <commit>] | --agents [--hours <1-168>]'
const { values, positionals } = (() => {
  try { return parseArgs({ options: { release: { type: 'string' }, agents: { type: 'boolean' }, hours: { type: 'string' } }, allowPositionals: true }) } catch { return stop(usage, 2) }
})()
const asked = values.release?.trim().toLowerCase()
if (positionals.length > 1 || (asked !== undefined && !/^[0-9a-f]{7,40}$/.test(asked))) stop(usage, 2)
const hours = Number(values.hours ?? 48)
if (!Number.isInteger(hours) || hours < 1 || hours > 168 || (values.agents ? positionals.length > 0 || asked !== undefined : values.hours !== undefined)) stop(usage, 2)
const loop = JSON.parse(readFileSync(new URL('../../scoreboard/trace-loop.json', import.meta.url), 'utf8')) as { requests: string[] }
const request = positionals[0]?.trim() || loop.requests[0]

const base = (process.env.TRAJECTDB_URL || 'http://127.0.0.1:4318').replace(/\/$/, '')
class TraceHttpError extends Error {
  readonly status: number
  constructor(status: number) {
    super('Trace read failed')
    this.status = status
  }
}
const traceReadFailed = (error: unknown): never =>
  stop(`TrajectDB could not be read${error instanceof TraceHttpError ? ` (HTTP ${error.status})` : ''}.${
    error instanceof TraceHttpError && (error.status === 401 || error.status === 403) ? ' The trace key is missing or refused: AGENTS.md, "Commands that fail in the app".' : ''}`, 1)
const key = (() => {
  try { return process.env.TRAJECTDB_KEY_FILE ? readFileSync(process.env.TRAJECTDB_KEY_FILE, 'utf8').trim() : '' }
  catch { return traceReadFailed(null) }
})()
const LIMIT = 10_000
async function query<T = SpanRow>(sql: string): Promise<T[]> {
  const response = await fetch(`${base}/api/v1/query`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ query: `${sql} LIMIT ${LIMIT}` }), signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) throw new TraceHttpError(response.status)
  const rows = (await response.json() as { rows?: T[] }).rows
  if (!Array.isArray(rows)) throw new Error('no rows in its answer')
  if (rows.length >= LIMIT) throw new Error('more rows than one read holds')
  return rows
}
async function agentRows(where: string): Promise<SpanRow[]> {
  const rows = await query<{ trace_id?: string; name?: string; start_time?: number | string; run?: unknown; input?: unknown }>(
    `SELECT name, start_time, attributes.run AS run, attributes.input AS input, trace_id FROM spans WHERE ${where} ORDER BY start_time DESC`)
  return rows.map(row => ({ trace_id: row.trace_id ?? '', name: row.name, start_time: row.start_time, attributes: { run: row.run, input: row.input } }))
}
async function liveCommit(): Promise<string | null> {
  try {
    const response = await fetch(process.env.DAZL_HEALTH_URL || 'https://dazl.ai/api/health', { signal: AbortSignal.timeout(10_000) })
    const commit = (await response.json() as { commit?: unknown }).commit
    return typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) ? commit : null
  } catch { return null }
}

const GITHUB = (process.env.DAZL_GITHUB_API || 'https://api.github.com').replace(/\/$/, '')
/** One of GitHub's answers, or null when it could not be read. The token goes to GitHub only. */
async function github<T>(path: string): Promise<T | null> {
  const token = GITHUB === 'https://api.github.com' ? process.env.GITHUB_TOKEN : undefined
  try {
    const response = await fetch(`${GITHUB}/repos/${process.env.DAZL_AGENT_REPO || 'gagan114662/dazl'}/${path}`, {
      headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(20_000),
    })
    return response.ok ? await response.json() as T : null
  } catch { return null }
}
/** Every page of a list until a short one; null when a page could not be read or the list does not end within `most` pages. */
async function pages<T>(path: string, most: number, read: (answer: unknown) => unknown): Promise<T[] | null> {
  const out: T[] = []
  for (let page = 1; page <= most; page++) {
    const list = read(await github(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`))
    if (!Array.isArray(list)) return null
    out.push(...list as T[])
    if (list.length < 100) return out
  }
  return null
}

async function agents(): Promise<string> {
  const project = process.env.DAZL_AGENT_PROJECT || 'DAZL'
  if (!/^[A-Z][A-Z0-9]{0,15}$/.test(project)) stop('DAZL_AGENT_PROJECT is not a project key such as DAZL', 2)
  const now = Date.now(), from = (h: number) => `agent_name = 'infinitary-agents' AND attributes.run LIKE '${project}-%' AND start_time > ${now - h * 3_600_000}000000`
  const long = from(LONG_DAYS * 24), recent = from(hours)
  // one at a time: each reads much of the store
  const events = await agentRows(`${long} AND name IN ('dispatched', 'pr_opened', 'merged', 'status', 'failed')`)
  const failures = await agentRows(`${recent} AND (name IN ('failed', 'interrupted') OR (name = 'ci' AND attributes.input LIKE '%"red"%'))`)
  // The trace links session rows to their task. Limit output at the store, before unrelated rows can consume the read limit.
  const traces = [...new Set(events.map(e => e.trace_id).filter(id => /^[0-9a-f]{32}$/i.test(id)))]
  const scope = [`attributes.run LIKE '${project}-%'`, ...(traces.length ? [`trace_id IN (${traces.map(id => `'${id}'`).join(', ')})`] : [])].join(' OR ')
  const errorSpans = `FROM spans WHERE agent_name = 'infinitary-agents' AND start_time > ${now - hours * 3_600_000}000000 AND start_time <= ${now}000000 AND status = 'ERROR' AND name LIKE 'tool %'`
  const errors = await query<Omit<SpanRow, 'attributes'> & { run?: unknown; output?: unknown }>(`SELECT trace_id, name, start_time, attributes.run AS run, attributes.output AS output ${errorSpans} AND (${scope}) ORDER BY start_time DESC`)
    .then(rows => toolErrors(rows.map(({ trace_id, name, start_time, run, output }) => ({ trace_id, name, start_time, attributes: { run, output } })), events, project))
    .catch(() => null)
  // A linked call can arrive between reads. Count only the complement, including rows with no run attribute.
  const count = errors && await query<{ calls: number | string }>(`SELECT count(*) AS calls ${errorSpans} AND NOT COALESCE((${scope}), false)`).catch(() => null)
  const rawCount = count?.[0]?.calls
  const n = typeof rawCount === 'string' && /^\d+$/.test(rawCount) ? Number(rawCount) : rawCount
  const outside = typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null
  const seen = seenOf(await query<{ task: string; last: number }>(`SELECT attributes.run AS task, max(start_time) AS last FROM spans WHERE ${long} GROUP BY attributes.run ORDER BY last DESC`))
  const live = await liveCommit()
  const open = await pages('pulls?state=open', 10, a => a)
  // A closed PR can explain an unreleased commit even if it predates the reporting window.
  const closed = await pages('pulls?state=closed&sort=updated&direction=desc', 30, a => a)
  const ahead = live ? await pages<{ sha?: unknown }>(`compare/${live}...main`, 20, a => (a as { commits?: unknown } | null)?.commits) : null
  return agentReport({
    events, recent: failures, seen,
    errors, outside,
    pulls: open && closed ? pullsOf([...closed, ...open]) : null, waiting: ahead && new Set(ahead.map(c => String(c.sha))), now, hours, project,
  })
}

if (values.agents) try { console.log(await agents()) } catch (error) { traceReadFailed(error) }
else try {
  // the group is a hash of the request (12 hex characters), so it is safe in the query; runsOf checks the field it came from
  const group = requestGroup(request)!
  const [roots, live] = await Promise.all([query(`SELECT trace_id, start_time, attributes FROM spans WHERE name = 'scan.discovery' AND attributes LIKE '%${group}%' ORDER BY start_time DESC`), liveCommit()])
  const runs = runsOf(roots, group)
  const { now, before } = releasesOf(runs, asked)
  // the id comes from the store: only one shaped as a trace id goes into the query
  const trace = now[0]?.trace
  const rows = trace && /^[0-9a-f]{32}$/.test(trace)
    ? await query(`SELECT trace_id, name, attributes FROM spans WHERE trace_id = '${trace}' AND name IN ('lead.decision', 'lead.readiness', 'page.read', 'page.public_reader')`) : []
  console.log(whyReport(request, now, before, reasonsOf(rows), live, asked ? 0 : withoutRise(runs)))
  if (!now.length) process.exitCode = 1
} catch (error) {
  traceReadFailed(error)
}
