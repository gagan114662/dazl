// Copies captured scan traces into TrajectDB as OTLP spans (lib/evals/trajectdb.ts): the steps only, never page text. Reads scan_traces rows as JSON lines on standard input - {id, job_id, attempt, created_at, trace}, the
// trace as stored (a JSON string or an object) - so it runs wherever TrajectDB is, fed by a read of the store on its own host:
//   <rows as JSON lines> | node --experimental-strip-types --no-warnings scripts/traces-to-trajectdb.mts
// TRAJECTDB_URL: the store's OTLP address (default http://127.0.0.1:4318). TRAJECTDB_KEY_FILE: a file holding its API key.
// Prints counts only. A row that cannot be read is counted and the rest go on; the exit status is 1 if any row or batch failed.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { decisionSpans, otlpBody, trajectSpans, type OtlpSpan } from '../lib/evals/trajectdb.ts'
import type { Trace } from '../lib/evals/trace.ts'

const base = (process.env.TRAJECTDB_URL || 'http://127.0.0.1:4318').replace(/\/$/, '')
const keyFile = process.env.TRAJECTDB_KEY_FILE
const key = keyFile ? readFileSync(keyFile, 'utf8').trim() : ''
const BATCH = 500

async function send(spans: OtlpSpan[]): Promise<void> {
  const response = await fetch(`${base}/v1/traces`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(otlpBody(spans)), signal: AbortSignal.timeout(30_000),
  })
  await response.body?.cancel().catch(() => {})
  if (!response.ok) throw new Error(`trajectdb_http_${response.status}`)
}

let rows = 0, copied = 0, steps = 0, failedSteps = 0, refused = 0
let pending: OtlpSpan[] = [], waiting = { rows: 0, steps: 0, failed: 0 }
// A row counts as copied only once its batch is sent. A store that refuses a batch ends the run: every later batch would go
// the same way, and the ids are fixed, so copying the same rows again repairs it.
async function flush(): Promise<void> {
  if (!pending.length) return
  try { await send(pending) } catch (error) {
    console.error(JSON.stringify({ trajectdb_copy: 'send_failed', rows, copied, refused, error: error instanceof Error ? error.message.slice(0, 80) : 'failed' }))
    process.exit(1)
  }
  copied += waiting.rows; steps += waiting.steps; failedSteps += waiting.failed
  pending = []; waiting = { rows: 0, steps: 0, failed: 0 }
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue
  rows++
  let trace: Trace, spans: OtlpSpan[]
  try {
    const row = JSON.parse(line) as { id: string; job_id: string; attempt: number; created_at: number; trace: string | Trace }
    trace = typeof row.trace === 'string' ? JSON.parse(row.trace) as Trace : row.trace
    const extra = row as { decisions?: { url?: string; fate?: string }[]; decisions_only?: boolean }
    // decisions_only: the search was copied earlier, so only its decision steps are added and its stored rows are left alone.
    spans = extra.decisions_only ? decisionSpans(trace, extra.decisions ?? [], (BigInt(row.created_at) * BigInt(1_000_000_000)).toString()) : trajectSpans(row, trace)
  } catch (error) {
    refused++
    console.error(JSON.stringify({ trajectdb_copy: 'row_failed', row: rows, error: error instanceof Error && /^[a-z_:0-9 ]{1,60}$/.test(error.message) ? error.message : 'unreadable' }))
    continue
  }
  pending.push(...spans)
  waiting.rows++; waiting.steps += trace.spans.length; waiting.failed += trace.spans.filter(s => s.error).length
  if (pending.length >= BATCH) await flush()
}
await flush()
console.log(JSON.stringify({ trajectdb_copy: 'done', rows, copied, steps, failed_steps: failedSteps, refused }))
if (refused) process.exit(1)
