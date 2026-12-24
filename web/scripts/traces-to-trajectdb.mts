// Copies captured scan traces into TrajectDB as OTLP spans (lib/evals/trajectdb.ts): the steps only, never page text or
// personal details. Reads scan_traces rows as JSON lines on standard input - {id, job_id, attempt, created_at, trace}, the
// trace as stored (a JSON string or an object) - so it runs wherever TrajectDB is, fed by a read of the store on its own host:
//   <rows as JSON lines> | node --experimental-strip-types --no-warnings scripts/traces-to-trajectdb.mts
// TRAJECTDB_URL: the store's OTLP address (default http://127.0.0.1:4318). TRAJECTDB_KEY_FILE: a file holding its API key.
// Prints counts only. A row that cannot be read or copied is counted and the rest go on; the exit status is 1 if any failed.
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { otlpBody, trajectSpans, type OtlpSpan } from '../lib/evals/trajectdb.ts'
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
let pending: OtlpSpan[] = []
const flush = async () => { if (pending.length) { const out = pending; pending = []; await send(out) } }
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (!line.trim()) continue
  rows++
  try {
    const row = JSON.parse(line) as { id: string; job_id: string; attempt: number; created_at: number; trace: string | Trace }
    const trace = typeof row.trace === 'string' ? JSON.parse(row.trace) as Trace : row.trace
    const spans = trajectSpans(row, trace)
    pending.push(...spans)
    steps += trace.spans.length
    failedSteps += trace.spans.filter(s => s.error).length
    copied++
    if (pending.length >= BATCH) await flush()
  } catch (error) {
    refused++
    console.error(JSON.stringify({ trajectdb_copy: 'row_failed', row: rows, error: error instanceof Error && /^[a-z_:0-9 ]{1,60}$/.test(error.message) ? error.message : 'unreadable' }))
  }
}
try { await flush() } catch (error) {
  console.error(JSON.stringify({ trajectdb_copy: 'send_failed', error: error instanceof Error ? error.message.slice(0, 80) : 'failed' }))
  process.exit(1)
}
console.log(JSON.stringify({ trajectdb_copy: 'done', rows, copied, steps, failed_steps: failedSteps, refused }))
if (refused) process.exit(1)
