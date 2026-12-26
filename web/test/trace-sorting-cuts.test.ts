// A company cut while sorting is a decision of the search too: a hash of its website host (#2703) and its reason code, nothing else.
import test from 'node:test'
import assert from 'node:assert/strict'
import { trajectSpans } from '../lib/evals/trajectdb.ts'

const sorting = { id: 's1', kind: 'search', name: 'sorting', start_ms: 1, duration_ms: 1, input: {}, output: { decisions: [{ host: 'one.example', reason: 'not_end_buyer' }, { host: null, reason: 'off_list' }] } }
const trace = { id: 't1', path: 'scan.discovery', started_at: '2027-01-15T00:00:00.000Z', synthetic: true, redacted: true, agent: { label: 'test' }, input: { request: 'software' }, spans: [sorting], output: { outcome: 'done', leads: [] } } as never
const row = { id: 't1', job_id: 'j1', attempt: 1, created_at: 1_800_000_000 } as never

test('every company cut while sorting is a rejected decision with its reason, even when the search shows no lead', () => {
  const got = trajectSpans(row, trace).filter(s => s.name === 'lead.decision').map(s => Object.fromEntries(s.attributes.map(a => [a.key, String(Object.values(a.value)[0])])))
  // b6047127a8bdb494: the first 16 hex characters of SHA-256 of "dazl.host:one.example".
  assert.deepEqual(got.map(a => [a['dazl.host_hash'], a['dazl.decision'], a['dazl.reason']]), [['b6047127a8bdb494', 'rejected', 'sorting:not_end_buyer'], [undefined, 'rejected', 'sorting:off_list']])
})
