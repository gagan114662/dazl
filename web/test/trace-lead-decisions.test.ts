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
  assert.deepEqual(got.map(a => [a['dazl.decision'], a['dazl.reason']]), [['accepted', 'unknown'], ['rejected', 'fit_filter:outside_service_area'], ['review', 'other']])
  assert.ok(rest.every(s => s.parentSpanId === root.spanId && s.name === 'lead.decision'))
  assert.equal(JSON.stringify(rest).includes('Made Up'), false)
  assert.deepEqual(trajectSpans(row, trace).map(s => s.spanId), [root, ...rest].map(s => s.spanId))
})

test('#2687 accepted decisions record Ready or the readiness reason, while review and rejection keep their own reasons', () => {
  const lead = (url: string, review_reason: string | null, readiness?: { ready: boolean; reason: string | null }) =>
    ({ company: 'Fixture Company', source_url: url, review_reason, readiness })
  const t = { ...(trace as object), output: { outcome: 'done', leads: [
    lead('https://four.example/', null, { ready: true, reason: null }),
    lead('https://five.example/', null, { ready: false, reason: 'office_phone_only' }),
    lead('https://six.example/', 'source_review_required'),
    lead('https://seven.example/', null, { ready: false, reason: 'Private text from a page' }),
    lead('https://eight.example/', null, { ready: false, reason: null }),
    lead('https://nine.example/', null, { ready: false, reason: '' }),
    lead('https://ten.example/', null, { ready: false, reason: '  ' }),
    lead('https://eleven.example/', null, { ready: false, reason: 'private.example' }),
  ] } } as never
  const [root, ...spans] = trajectSpans({ ...(row as object), decisions: [{ url: 'https://two.example/', fate: 'dropped:fit_filter:qualify_below_bar' }] } as never, t)
  const decisions = spans.filter(s => s.name === 'lead.decision')
  const fields = decisions.map(s => Object.fromEntries(s.attributes.map(a => [a.key, Object.values(a.value)[0]])))
  assert.deepEqual(fields.map(a => [a['dazl.decision'], a['dazl.reason']]), [
    ['accepted', 'ready'], ['accepted', 'office_phone_only'], ['review', 'source_review_required'],
    ['accepted', 'other'], ['accepted', 'unknown'], ['accepted', 'unknown'], ['accepted', 'unknown'],
    ['accepted', 'other'], ['rejected', 'fit_filter:qualify_below_bar'],
  ])
  assert.ok(decisions.every(s => s.parentSpanId === root.spanId))
  assert.doesNotMatch(JSON.stringify(decisions), /Fixture Company|Private text|private\.example|https?:\/\//)
})

// #2703: a decision names its company only by a hash of the website host, never the address, and the same host gives the same hash
// in every search, so decisions can be grouped by company across searches and releases.
test('each decision carries a hash of its website host and never the host', () => {
  const attrsOf = (spans: { attributes: { key: string; value: object }[] }[]) => spans.map(s => Object.fromEntries(s.attributes.map(a => [a.key, String(Object.values(a.value)[0])])))
  const first = trajectSpans(row, trace).slice(1)
  // The first 16 hex characters of SHA-256 of "dazl.host:" and the host.
  assert.deepEqual(attrsOf(first).map(a => [a['dazl.host_hash'], a['url.domain']]), [['b6047127a8bdb494', undefined], ['df67b829dad78c93', undefined], ['6ca452aca1d991cd', undefined]])
  assert.deepEqual(['one.example', 'two.example', 'three.example'].filter(h => JSON.stringify(first).includes(h)), [])
  // Another search that rules out the first company, from another of its pages with its host in capitals.
  const other = trajectSpans({ ...(row as object), id: 't2', decisions: [{ url: 'https://ONE.example/contact', fate: 'dropped:fit_filter:qualify_below_bar' }] } as never, { ...(trace as object), id: 't2' } as never).slice(1)
  assert.equal(attrsOf(other)[0]['dazl.host_hash'], 'b6047127a8bdb494')
})
