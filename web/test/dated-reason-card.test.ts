// What the person sees of a lead's dated reason, read from the stored lead as the leads API returns it: the reason in one sentence,
// the day (said to be seen on the source page only when its proof is one the read side recognises), and the link to that page.
import test from 'node:test'
import assert from 'node:assert/strict'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { eventDayVerified } from '../lib/scan/scoreboard.ts'
import { discoverMissing } from '../lib/discover/card.ts'

const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10)
const shown = (d: string) => { const [y, m, dd] = d.split('-'); return `${+dd} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m - 1]} ${y}` }
const ITEM = 'https://www.northfield.example/news/a-second-warehouse/'
const stored = (over: Record<string, unknown> = {}) => ({ id: 'l1', source_kind: 'discover', company: 'Northfield Supply', name: 'Dana Ruiz', signal: 'Opened a second warehouse to shorten delivery times.', source_url: ITEM, evidence_excerpt: 'Northfield Supply has opened a second warehouse to shorten delivery times for its customers.',
  event_date: day(12), date_status: 'verified', event_date_proof: 'page_structured', review_reason: null, fit: 4, intent: 4, why: 'Event timing is from the cited source.', fit_rationale: 'Runs a warehouse that needs regular cleaning.', icp_match: null, company_domain: 'northfield.example', contact: null, confidence: 65, enrichments: [], ...over })
// day_verified is what GET /api/leads puts on each lead (app/api/leads/route.ts): the read side's own check of the stored proof
const fromApi = (l: ReturnType<typeof stored>) => ({ ...l, day_verified: eventDayVerified(l as never) })

test('a stored dated reason shows as its sentence, its day seen on the source page, and the link to that page', () => {
  for (const proof of ['page_structured', 'page_bound']) {
    const card = leadCardSummary(fromApi(stored({ event_date_proof: proof })) as never)
    assert.equal(card.reason, 'Opened a second warehouse to shorten delivery times.')
    assert.equal(card.date, `Date seen on the source page: ${shown(day(12))}`)
    assert.deepEqual([card.sourceUrl, card.sourceHost], [ITEM, 'northfield.example'])
    assert.equal(card.why, 'Runs a warehouse that needs regular cleaning.', 'why the company fits stays the card\'s own line')
  }
  assert.deepEqual(discoverMissing(stored() as never).filter(m => /date/.test(m)), [], 'nothing about the date is listed as missing')
})

test('no reason line without a day the read side accepts: an undated item, an unproven day, a day still to come, a proof kind it does not know', () => {
  const undated = leadCardSummary(fromApi(stored({ event_date: null, date_status: 'undated', event_date_proof: null })) as never)
  assert.deepEqual([undated.reason, undated.date], [null, 'No dated source'])
  const unproven = leadCardSummary(fromApi(stored({ date_status: 'unverified', event_date_proof: null })) as never)
  assert.deepEqual([unproven.reason, unproven.date], [null, `claimed event date ${shown(day(12))}`])
  assert.equal(leadCardSummary(fromApi(stored({ event_date: day(-3) })) as never).reason, null)
  assert.equal(leadCardSummary(fromApi(stored({ event_date_proof: 'model_said_so' })) as never).reason, null)
})

test('the reason line is the discovery lead\'s; a lead of another lane keeps its card as it was', () => {
  const other = leadCardSummary({ ...fromApi(stored()), source_kind: 'jobboards' } as never)
  assert.equal(other.reason, null)
  assert.equal(other.date, `Date seen on the source page: ${shown(day(12))}`)
})

test('the reason is never printed twice: a card whose main line is already the stored signal has no second line', () => {
  const card = leadCardSummary(fromApi(stored({ fit_rationale: null, why: null })) as never)
  assert.equal(card.why, 'Opened a second warehouse to shorten delivery times.')
  assert.equal(card.reason, null)
  assert.equal(card.date, `Date seen on the source page: ${shown(day(12))}`)
  // the same when a stored line says the same sentence as the signal, as the main line or as the timing line under a fit rationale
  assert.equal(leadCardSummary(fromApi(stored({ fit_rationale: null, why: 'Opened a second warehouse to shorten delivery times.' })) as never).reason, null)
  assert.equal(leadCardSummary(fromApi(stored({ why: 'Opened a second warehouse to shorten delivery times.' })) as never).reason, null)
})

test('a long reason is one sentence on the card', () => {
  const card = leadCardSummary(fromApi(stored({ signal: 'Opened a second warehouse to shorten delivery times. It also hired four drivers and bought two vans for the new routes.' })) as never)
  assert.equal(card.reason, 'Opened a second warehouse to shorten delivery times.')
})
