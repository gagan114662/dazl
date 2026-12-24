// A search trace with no recorded steps is missing them: it must not say its capture is complete.
import test from 'node:test'
import assert from 'node:assert/strict'
import { trajectSpans } from '../lib/evals/trajectdb.ts'

const row = { id: 't1', job_id: 'j1', tenant_id: 'u1', created_at: 1_800_000_000 } as never
const trace = (spans: unknown[]) => ({ id: 't1', path: 'scan.discovery', started_at: '2027-01-15T00:00:00.000Z', synthetic: true, redacted: true, agent: { label: 'test' }, input: { request: 'dentists' }, spans, output: { outcome: 'done', leads: [] }, capture: { complete: true } }) as never
const complete = (spans: unknown[]) => {
  const a = trajectSpans(row, trace(spans))[0].attributes.find(x => x.key === 'dazl.capture_complete')
  return Object.values(a!.value)[0]
}

test('no steps means the capture is not complete', () => {
  assert.equal(String(complete([])), 'false')
})

test('a trace with steps keeps what capture reported', () => {
  assert.equal(String(complete([{ id: 's1', kind: 'search', name: 'web.search', start_ms: 1_800_000_000_000, duration_ms: 5, input: { queries: ['a'] }, output: {} }])), 'true')
})
