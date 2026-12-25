// npm run why: prints why the leads of the loop's search are not Ready yet, from TrajectDB (lib/evals/why.ts). Read-only.
//   npm run why                              the first search of scoreboard/trace-loop.json, on its newest recorded release
//   npm run why -- "<search>"                another recorded search, worded as it was run
//   npm run why -- --release <commit>        an earlier release
// Run it where TrajectDB is. TRAJECTDB_URL (default http://127.0.0.1:4318) and TRAJECTDB_KEY_FILE as for traces-to-trajectdb.mts;
// DAZL_HEALTH_URL is where the live commit is read. It ends with the next step the loop in AGENTS.md asks for. Exit status 1 when TrajectDB could not be read or holds no run of the search.
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { requestGroup } from '../lib/evals/trajectdb.ts'
import { reasonsOf, releasesOf, runsOf, whyReport, withoutRise, type SpanRow } from '../lib/evals/why.ts'

const stop = (message: string, code: number): never => { console.error(message); process.exit(code) }
const usage = 'usage: npm run why -- ["<search>"] [--release <commit>]'
const { values, positionals } = (() => {
  try { return parseArgs({ options: { release: { type: 'string' } }, allowPositionals: true }) } catch { return stop(usage, 2) }
})()
const asked = values.release?.trim().toLowerCase()
if (positionals.length > 1 || (asked !== undefined && !/^[0-9a-f]{7,40}$/.test(asked))) stop(usage, 2)
const loop = JSON.parse(readFileSync(new URL('../../scoreboard/trace-loop.json', import.meta.url), 'utf8')) as { requests: string[] }
const request = positionals[0]?.trim() || loop.requests[0]

const base = (process.env.TRAJECTDB_URL || 'http://127.0.0.1:4318').replace(/\/$/, '')
const key = process.env.TRAJECTDB_KEY_FILE ? readFileSync(process.env.TRAJECTDB_KEY_FILE, 'utf8').trim() : ''
const LIMIT = 10_000
async function query(sql: string): Promise<SpanRow[]> {
  const response = await fetch(`${base}/api/v1/query`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ query: `${sql} LIMIT ${LIMIT}` }), signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const rows = (await response.json() as { rows?: SpanRow[] }).rows
  if (!Array.isArray(rows)) throw new Error('no rows in its answer')
  if (rows.length >= LIMIT) throw new Error('more rows than one read holds')
  return rows
}
async function liveCommit(): Promise<string | null> {
  try {
    const response = await fetch(process.env.DAZL_HEALTH_URL || 'https://dazl.ai/api/health', { signal: AbortSignal.timeout(10_000) })
    const commit = (await response.json() as { commit?: unknown }).commit
    return typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) ? commit : null
  } catch { return null }
}

try {
  // the group is a hash of the request (12 hex characters), so it is safe in the query; runsOf checks the field it came from
  const group = requestGroup(request)!
  const [roots, live] = await Promise.all([query(`SELECT trace_id, start_time, attributes FROM spans WHERE name = 'scan.discovery' AND attributes LIKE '%${group}%' ORDER BY start_time DESC`), liveCommit()])
  const runs = runsOf(roots, group)
  const { now, before } = releasesOf(runs, asked)
  // the id comes from the store: only one shaped as a trace id goes into the query
  const trace = now[0]?.trace
  const rows = trace && /^[0-9a-f]{32}$/.test(trace)
    ? await query(`SELECT trace_id, name, attributes FROM spans WHERE trace_id = '${trace}' AND name IN ('lead.decision', 'lead.readiness')`) : []
  console.log(whyReport(request, now, before, reasonsOf(rows), live, asked ? 0 : withoutRise(runs)))
  if (!now.length) process.exitCode = 1
} catch (error) {
  stop(`TrajectDB at ${base} could not be read: ${error instanceof Error ? error.message : 'failed'}`, 1)
}
