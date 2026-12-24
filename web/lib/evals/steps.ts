// The buyer search (lib/search/hermes-search.ts) makes its own web searches, page reads and model questions, outside the seams
// runJob hands the trace recorder (RunDeps.trace, fetchImpl), so its captured traces had no spans. runJob now runs a captured
// attempt inside withTraceSteps, and each of those steps is recorded through traceStep: kind, name, what it was asked, how
// long it took, whether it worked and what it cost. A step started inside another (a company's research) names that step as
// its parent, so a company's research reports the cost of its own model questions.
// Outside a captured attempt traceStep only runs the step: capture off, or a replay that records through its own recorder
// (beginScanTrace returns null there), records nothing and changes nothing.
// What a step records is metadata only - queries, URLs, stage names, counts, token use, codes - never page text, a prompt or
// a reply; the whole trace is redacted again before it is stored (capture.ts).
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Span, StepKind, TraceRecorder } from './trace.ts'

export interface StepNote {
  // The step's own cost in US$, as the provider's reported usage prices it; null when it is not known (never 0 for unknown).
  cost(usd: number | null): void
  // Fields added to the step's output (numbers, codes, model names: nothing a person wrote or a page said).
  set(fields: Record<string, unknown>): void
  // The step ended without the result it was for, though nothing was thrown (a dropped search batch, an unread page).
  // The first reason given is kept.
  fail(code: string): void
}
const NONE: StepNote = { cost() {}, set() {}, fail() {} }
const scope = new AsyncLocalStorage<{ recorder: TraceRecorder; parent?: string }>()

export function withTraceSteps<T>(recorder: TraceRecorder, run: () => T): T {
  return scope.run({ recorder }, run)
}

// Runs `run` exactly as it would run unrecorded: its value and its error reach the caller unchanged. Recording never throws into
// the step; `input` and `out` are read only while a capture is on.
export async function traceStep<T>(kind: StepKind, name: string, input: () => Record<string, unknown>, run: (note: StepNote) => Promise<T>, out: (result: T) => Record<string, unknown> = () => ({})): Promise<T> {
  const at = scope.getStore()
  if (!at) return run(NONE)
  const s = at.recorder.open(kind, name, safely(input) ?? {}, at.parent)
  const added: Record<string, unknown> = {}
  let cost: number | null | undefined, failed: string | undefined
  const note: StepNote = { cost: usd => { cost = usd }, set: fields => { Object.assign(added, fields) }, fail: code => { failed ??= code } }
  try {
    const result = await scope.run({ recorder: at.recorder, parent: s.id }, () => run(note))
    s.output = { ...safely(() => out(result)), ...added }
    if (failed !== undefined) s.error = failed.slice(0, 300)
    return result
  } catch (error) {
    s.output = Object.keys(added).length ? { ...added } : null
    s.error = (error instanceof Error ? error.message : String(error)).slice(0, 300)
    throw error
  } finally {
    at.recorder.close(s, cost)
  }
}

function safely<T>(read: () => T): T | undefined {
  try { return read() } catch { return undefined }
}

// What a step's model questions cost, its own and those of every step inside it: null when any of them has no known price.
export function costWithin(spans: readonly Span[], id: string): number | null {
  const parent = new Map(spans.map(s => [s.id, s.parent]))
  const inside = (s: Span) => { for (let p = s.parent; p; p = parent.get(p)) if (p === id) return true; return false }
  let usd = 0
  for (const s of spans) {
    if ((s.kind !== 'model_call' && s.kind !== 'model') || !inside(s)) continue
    if (typeof s.cost_usd !== 'number') return null
    usd += s.cost_usd
  }
  return usd
}
