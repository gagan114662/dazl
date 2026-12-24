// Every accept or reject of a search is a child step of it, with the reason's code and no company name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { trajectSpans } from '../lib/evals/trajectdb.ts'

const trace = { id: 't1', path: 'scan.discovery', started_at: '2027-01-15T00:00:00.000Z', synthetic: true, redacted: true, agent: { label: 'test' }, input: { request: 'dentists' }, spans: [], output: { outcome: 'done', leads: [] } } as never
const row = { id: 't1', job_id: 'j1', attempt: 1, created_at: 1_800_000_000, decisions: [
  { company: 'Made Up One', url: 'https://one.example/a', fate: 'verified' },
  { company: 'Made Up Two', url: 'https://two.example/b', fate: 'dropped:fit_filter:outside_service_area' },
  { company: 'Made Up Three', url: 'https://three.example/', fate: 'review:free text about a person' },
] } as never

test('each decision is a child of the search with its reason', () => {
  const [root, ...rest] = trajectSpans(row, trace)
  const got = rest.map(s => Object.fromEntries(s.attributes.map(a => [a.key, String(Object.values(a.value)[0])])))
  assert.deepEqual(got.map(a => [a['dazl.decision'], a['dazl.reason']]), [['accepted', undefined], ['rejected', 'fit_filter:outside_service_area'], ['review', 'other']])
  assert.ok(rest.every(s => s.parentSpanId === root.spanId && s.name === 'lead.decision'))
  assert.equal(JSON.stringify(rest).includes('Made Up'), false)
  assert.deepEqual(trajectSpans(row, trace).map(s => s.spanId), [root, ...rest].map(s => s.spanId))
})

test('leads the search kept or held are decisions too', () => {
  const t = { ...(trace as object), output: { outcome: 'done', leads: [{ company: 'Made Up Four', source_url: 'https://four.example/', review_reason: null }, { company: 'Made Up Five', source_url: 'https://five.example/', review_reason: 'source_review_required' }] } } as never
  const got = trajectSpans({ ...(row as object), decisions: [{ url: 'https://two.example/', fate: 'dropped:fit_filter:qualify_below_bar' }] } as never, t).slice(1)
  assert.deepEqual(got.map(s => String(Object.values(s.attributes.find(a => a.key === 'dazl.decision')!.value)[0])), ['accepted', 'review', 'rejected'])
})
