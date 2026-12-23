import test from 'node:test'
import assert from 'node:assert/strict'
import { quoteShowsEvent, type Stage } from '../lib/scan/sales-hiring-gate.ts'

// The requested rule for the shared funding reader: a quote proves a raise only for the company that raised it, and only for a completed
// round, whichever verb introduces it. Press-release wording with made-up companies.
const shows = (quote: string, lead: string, stage: Stage = 'series a') => quoteShowsEvent(quote, null, true, lead, stage)

test('a funding quote credits the company that raised the round, not the company that announced it', () => {
  for (const [quote, lead] of [
    ['We announced that Tarnavip has raised a $10M Series A', 'Orbelwick'],
    ['We announced Tarnavip raised a $10M Series A', 'Orbelwick'],
    ['Tarnavip announced on Monday that Orbelwick closed a $10M Series A', 'Tarnavip'],
    ['Orbelwick announced today that it has raised a $10M Series A', 'Tarnavip'],
    ['Tarnavip unveiled that Orbelwick has secured a $10M Series A', 'Tarnavip'],
    ['Orbelwick announced a partnership and raised a $10M Series A', 'Tarnavip'],
    ['Tarnavip announced that Orbelwick expanded and raised a $10M Series A', 'Tarnavip'],
    ['Tarnavip announced its investment in Orbelwick and raised a $10M Series A', 'Orbelwick'],
    ['Tarnavip announced the Orbelwick Series A', 'Tarnavip'],
    ['Tarnavip announced the $10M Series A of Orbelwick', 'Tarnavip'],
    ['Tarnavip announced a $10M Series A for Orbelwick', 'Tarnavip'],
    ['Orbelwick Announces The Tarnavip Series A', 'Orbelwick'],
    ['Tarnavip announced Orbelwick Series A', 'Tarnavip'],
    ['Hyper Bloom’s $10M Series A closed', 'Bloom'],
  ]) assert.equal(shows(quote, lead), false, `${quote} (lead ${lead})`)
  for (const quote of [
    'We announced that Orbelwick has raised a $10M Series A',
    'Tarnavip announced on Monday that Orbelwick closed a $10M Series A',
    'Orbelwick announced today that it has raised a $10M Series A',
    'Orbelwick announced its $10M Series A',
    'Orbelwick announced a partnership and raised a $10M Series A',
    'Orbelwick announced a new CEO, and has raised a $10M Series A',
    'Tarnavip announced that Orbelwick expanded and raised a $10M Series A',
    'Yesterday Orbelwick’s $10M Series A closed',
  ]) assert.equal(shows(quote, 'Orbelwick'), true, quote)
  assert.equal(shows('Tarnavip announced its investment in Orbelwick and raised a $10M Series A', 'Tarnavip'), true)
})

test('a funding quote credits the company that was backed, not its investor', () => {
  for (const quote of [
    'We have backed Orbelwick in its Series A',
    'We funded Orbelwick in its Series A',
    'Tarnavip backed Orbelwick’s $10M Series A',
    'Tarnavip announced its investment in Orbelwick’s Series A',
    'Tarnavip announced its participation in Orbelwick’s Series A',
    'Tarnavip led Orbelwick’s Series A, which closed in March',
    'Tarnavip announced its investment in the Orbelwick Series A',
    'Tarnavip announced its Orbelwick Series A investment',
    'Tarnavip-backed Orbelwick raised a $10M Series A',
    'Orbelwick, a Tarnavip-backed startup, raised a $10M Series A',
    'Tarnavip, which backed Orbelwick in its Series A, raised a new $50M fund',
  ]) assert.equal(shows(quote, 'Tarnavip'), false, quote)
  assert.equal(shows('Tarnavip announced its investment in Orbelwick', 'Tarnavip', null), false)
  assert.equal(shows('Tarnavip, which backed Orbelwick, raised a $10M Series A', 'Orbelwick'), false)
  for (const quote of [
    'We have backed Orbelwick in its Series A',
    'Tarnavip backed Orbelwick in its Series A',
    'Orbelwick, backed by Tarnavip, raised a $10M Series A',
    'Orbelwick is backed by Tarnavip in its Series A',
    'Tarnavip-backed Orbelwick raised a $10M Series A',
    'Orbelwick Closes Tarnavip-Backed $10M Series A',
  ]) assert.equal(shows(quote, 'Orbelwick'), true, quote)
  assert.equal(shows('Tarnavip, which backed Orbelwick, raised a $10M Series A', 'Tarnavip'), true)
})

test('an announced round proves funding only when it is the completed round itself', () => {
  for (const quote of [
    'Orbelwick announced its Series A fundraising target',
    'Orbelwick announced its Series A investor event',
    'Orbelwick announced its upcoming Series A',
    'Orbelwick announced its Series A, pending regulatory approval',
    'Orbelwick announced its Series A. The round has not closed.',
    'Orbelwick announced its Series A. It is expected to close in March.',
    'Orbelwick announced its Series A, though it has not closed',
    'Orbelwick announced its Series A. We hope to raise it by March.',
    'Orbelwick announced its Series A close date',
    'Orbelwick announced a potential $10M Series A',
    'Orbelwick announced a forthcoming Series A',
    'Orbelwick announced its Series A is underway',
    'Orbelwick announced its Series A fundraising',
    'Orbelwick announced its target $10M Series A',
    'Orbelwick announced a Series A in the works',
    'Orbelwick announced its Series A, which remains open',
    'Orbelwick announced a Series A for later this year',
  ]) assert.equal(shows(quote, 'Orbelwick'), false, quote)
  for (const quote of [
    'Orbelwick announces $10 million Series A funding to accelerate growth',
    'Orbelwick Announces Close of $10M Series A Financing',
    'Orbelwick Announces $10M Series A Close',
    'Orbelwick announced its Series A funding close',
    'Orbelwick has announced the successful close of its Series A',
    'Orbelwick announced a $10M Series A round, led by Tarnavip, to grow its team',
    'Orbelwick announced its Series A, which closed in March',
    'Orbelwick announced its Series A. Terms were not disclosed.',
    'Orbelwick announced a new office and a $10M Series A',
    'Orbelwick announced its Series A has closed',
    'Orbelwick announced its $10M Series A was led by Tarnavip',
  ]) assert.equal(shows(quote, 'Orbelwick'), true, quote)
})

test('a later plan for another stage does not qualify the announced round', () => {
  for (const quote of [
    'Orbelwick announced its Series A. We plan to raise a Series B next year.',
    'Orbelwick announced its Series A. We plan to raise a Series B round next year.',
  ]) {
    assert.equal(shows(quote, 'Orbelwick'), true, quote)
    assert.equal(shows(quote, 'Orbelwick', null), true, `${quote} (no stage asked)`)
  }
  // A sentence that refers back to this round, or denies, conditions or closes a round, still qualifies it.
  for (const [later, stage] of [
    ['Orbelwick announced its Series A. We plan to close the Series A in March.', 'series a'],
    ['Orbelwick announced its Series A. The round, like its seed, has not closed.', 'series a'],
    ['Orbelwick announced its Series A. It is expected to close in March, two years after its seed.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise, unlike its seed, has not closed.', 'series a'],
    ['Orbelwick announced its Series A. Closing is expected in March, after the seed notes convert.', 'series a'],
    ['Orbelwick announced its Series A. The company’s financing, unlike its seed, is pending.', 'series a'],
    ['Orbelwick announced its Series A. We plan to extend the round before a Series B next year.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise is not final, and we plan to raise a Series B next year.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise isn’t final, and we plan to raise a Series B next year.', 'series a'],
    ['Orbelwick announced its Series A. Its $10M raise is pending approval, and we plan to raise a Series B next year.', 'series a'],
    ['Proud to announce our seed round. The round has not closed, ahead of a Series A next year.', 'seed'],
    ['Proud to announce our seed round. The round has not closed, ahead of a Series A next year.', null],
    // The "pleased to announce" reading keeps refusing any qualification; this change does not loosen it.
    ['Proud to announce our Series A. We plan to raise a Series B next year.', 'series a'],
  ] as const) assert.equal(shows(later, 'Orbelwick', stage), false, `${later} (${stage})`)
})
