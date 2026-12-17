import { test } from 'node:test'
import assert from 'node:assert/strict'
import { score, table, randomCases, reasonDate, titleOf, isNamed, hasVerifiedContact, SPEC_CASES, BAR } from '../scripts/acceptance.mts'

const NOW = 1_800_000_000, DAY = 86400
const lead = (i: number, over: Record<string, unknown> = {}) => ({ id: 'L' + i, company: 'Company ' + i, name: 'Dana Ruiz', discover_state: 'ready_email', event_date: NOW - 10 * DAY, source_url: 'https://c' + i + '.example/news', enrichments: [{ kind: 'person', value: 'Dana Ruiz, Operations Director' }], ...over })
const all = (n: number, over: (i: number) => Record<string, unknown> = () => ({})) => Array.from({ length: n }, (_, i) => lead(i, over(i)))
const links = (ls: { source_url: unknown }[], ok = true) => new Map(ls.map(l => [String(l.source_url), ok]))
const fits = (ls: { id: unknown }[]) => ({ competitors: 0, titleFits: new Set(ls.map(l => String(l.id))) })
const meta = { status: 'done', seconds: 10 * 60, usd: 5, nowS: NOW }

test('the spec list is ten cases and the bar is the spec bar', () => {
  assert.equal(SPEC_CASES.length, 10); assert.deepEqual(SPEC_CASES.map(c => c.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual(BAR, { companies: 30, competitors: 0, namedShare: 0.6, contactShare: 0.6, datedShare: 0.8, minutes: 15, reasonDays: 90 })
})

test('a search that meets every bar passes; each bar on its own can fail it', () => {
  const ls = all(40)
  assert.equal(score(ls, meta, links(ls), fits(ls)).passed, true)
  const few = all(29); assert.equal(score(few, meta, links(few), fits(few)).pass.companies, false)
  assert.equal(score(ls, meta, links(ls), { competitors: 1, titleFits: new Set(ls.map(l => l.id)) }).pass.competitors, false, 'one competitor fails')
  assert.equal(score(ls, meta, links(ls), { competitors: 0, titleFits: new Set(ls.slice(0, 23).map(l => l.id)) }).pass.named, false, '23 of 40 fitting titles is under 60%')
  assert.equal(score(ls, meta, links(ls), { competitors: 0, titleFits: new Set(ls.slice(0, 24).map(l => l.id)) }).pass.named, true, '24 of 40 is 60%')
  const noRoute = all(40, i => i < 17 ? { discover_state: 'no_contact' } : {}); assert.equal(score(noRoute, meta, links(noRoute), fits(noRoute)).pass.contact, false, '23 of 40 reachable')
  const old = all(40, i => i < 9 ? { event_date: NOW - 91 * DAY } : {}); assert.equal(score(old, meta, links(old), fits(old)).pass.dated, false, '31 of 40 recent is under 80%')
  assert.equal(score(ls, meta, links(ls, false), fits(ls)).pass.dated, false, 'a dead source link is not a dated reason')
  assert.equal(score(ls, { ...meta, seconds: 15 * 60 }, links(ls), fits(ls)).pass.time, false, 'fifteen minutes is not under fifteen')
  assert.equal(score(ls, { ...meta, status: 'failed' }, links(ls), fits(ls)).passed, false)
})

test('what was not graded is never a pass, and what the product did not give is not counted', () => {
  const ls = all(40), s = score(ls, meta, links(ls))
  assert.equal(s.pass.competitors, null); assert.equal(s.pass.named, null); assert.equal(s.passed, false, 'ungraded bars keep the search from passing')
  assert.equal(score(ls, { ...meta, seconds: null }, links(ls), fits(ls)).pass.time, false, 'no duration is not a pass')
  const undated = all(40, () => ({ event_date: null })); assert.equal(score(undated, meta, new Map(), fits(undated)).dated, 0)
  const future = all(40, () => ({ event_date: NOW + 30 * DAY })); assert.equal(score(future, meta, links(future), fits(future)).dated, 0, 'a date in the future is not a recent reason')
  const unnamedReady = all(40, () => ({ name: '' })); assert.equal(score(unnamedReady, meta, links(unnamedReady), fits(unnamedReady)).contact, 0, 'a route with nobody named is not a contact')
  assert.equal(score([], meta).passed, false); assert.equal(score([], meta).shares.contact, 0)
})

test('reading a lead: names, routes, titles and dates as the product returns them', () => {
  assert.equal(isNamed({ name: 'Dana Ruiz' }), true); assert.equal(isNamed({ name: 'Dana' }), false); assert.equal(isNamed({ name: null }), false)
  assert.equal(hasVerifiedContact({ discover_state: 'ready_linkedin' }), true); assert.equal(hasVerifiedContact({ discover_state: 'ready_request' }), false); assert.equal(hasVerifiedContact({ discover_state: 'review' }), false)
  assert.equal(titleOf({ enrichments: [{ kind: 'person', value: 'Dana Ruiz, Operations Director' }] }), 'Operations Director'); assert.equal(titleOf({ title: 'Owner' }), 'Owner'); assert.equal(titleOf({ enrichments: [{ kind: 'person', value: 'Dana Ruiz' }] }), '')
  assert.equal(reasonDate({ event_date: 1_799_000_000 }), 1_799_000_000); assert.equal(reasonDate({ event_date: 1_799_000_000_000 }), 1_799_000_000, 'milliseconds are read as milliseconds')
  assert.equal(reasonDate({ published_at: '2026-12-01' }), Math.floor(Date.parse('2026-12-01') / 1000)); assert.equal(reasonDate({ event_date: null, published_at: '' }), null)
})

test('the random pairs are new, distinct and off the fixed list; the table marks them and shows what did not run', () => {
  let k = 0; const two = randomCases(2, () => [0.1, 0.9, 0.5, 0.3][k++ % 4])
  assert.equal(two.length, 2); assert.deepEqual(two.map(c => c.n), [11, 12]); assert.ok(two.every(c => c.random))
  assert.notEqual(two[0].seller, two[1].seller); assert.notEqual(two[0].place, two[1].place)
  for (const c of two) assert.ok(!SPEC_CASES.some(s => s.seller === c.seller || s.place === c.place))
  const ls = all(40), out = table([{ c: SPEC_CASES[0], s: score(ls, meta, links(ls), fits(ls)) }, { c: two[0], s: null, note: 'REFUSED 409' }, { c: SPEC_CASES[1], s: score(ls, meta, links(ls)) }])
  assert.match(out, /PASS/); assert.match(out, /11\*/); assert.match(out, /REFUSED 409/); assert.match(out, /n\/g/, 'ungraded shows as not graded')
})
