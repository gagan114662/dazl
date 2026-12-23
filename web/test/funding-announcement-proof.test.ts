import test from 'node:test'
import assert from 'node:assert/strict'
import { quoteShowsEvent, type Stage } from '../lib/scan/sales-hiring-gate.ts'

// The requested funding-proof rule uses the reported announcement wording with made-up companies.
const shows = (quote: string, stage: Stage = 'series a') => quoteShowsEvent(quote, null, true, 'Orbelwick', stage)

test('funding proof accepts completed raises in an announcement clause or a named round', () => {
  for (const quote of [
    'We are pleased to announce that Orbelwick has raised a $10M Series A',
    'I’m proud to announce Orbelwick’s $10M Series A led by a returning investor',
    'Orbelwick is excited to announce its $10.5M Series A',
    'Today, we are pleased to announce our Series A',
    'We’re delighted to announce we’ve raised a $10M Series A',
    'We are thrilled to announce that we have successfully raised a $10M Series A',
    'This morning, Orbelwick is delighted to announce its Series A',
    'Proud to announce our Series A. There are no changes to our leadership team.',
    'Proud to announce our Series A. The funding will be used to expand next year.',
    'Proud to announce our Series A. The funding could support hiring.',
    'After months of work, we are pleased to announce our Series A',
    'Proud to announce our Series A. Revenue is expected to double.',
    'We are pleased to announce that Orbelwick has raised a $10M Series A. Terms of the investment were not disclosed.',
    'We are pleased to announce that Orbelwick has raised a $10M Series A. The funding may help us expand.',
    'We’re thrilled to announce we’ve raised our Series A! We couldn’t have raised this round without our community.',
    'Thrilled to announce we closed our Series A financing round',
    'Tarnavip is pleased to announce that Orbelwick has raised a $10M Series A',
    'At Tarnavip, we are pleased to announce that Orbelwick raised a Series A',
    'Orbelwick announced its $10M Series A',
  ]) assert.equal(shows(quote), true, quote)
  assert.equal(shows('Proud to announce our seed round led by a returning investor', 'seed'), true)
})

test('funding proof still rejects plans, hopes and announcements without a completed round', () => {
  for (const quote of [
    'Orbelwick plans to announce a $10M Series A raise',
    'Orbelwick hopes to raise a $10M Series A',
    'Orbelwick announced plans for a $10M Series A',
    'Orbelwick will be delighted to announce its $10M Series A',
    'We are happy to announce that Orbelwick hopes to raise a $10M Series A',
    'We are pleased to announce that Orbelwick has not raised its Series A',
    'Orbelwick is excited to announce its Series A fundraising target',
    'Orbelwick is excited to announce its Series A investor event',
    'Excited to announce our Series A, opening to investors next month',
    'Proud to announce our Series A (target $10M)',
    'Excited to announce our Series A, yet to close',
    'Thrilled to announce our Series A, though it has not closed',
    'Orbelwick is pleased to announce its $10M Series A, led by a returning investor contingent on final approval',
    'Thrilled to announce our Series A led by a returning investor, opening to investors next month',
    'Excited to announce our Series A led by a returning investor (target $10M)',
    'Thrilled to announce our Series A led by a returning investor next month',
    'Thrilled to announce our Series A! It is expected to close in March.',
    'Proud to announce our Series A. The round has not closed.',
    'Proud to announce our Series A. We expect to close in Q2.',
    'Proud to announce our Series A. Closing is pending regulatory approval.',
    'Proud to announce our Series A. We thank our investors. The round has not closed.',
    'Proud to announce our Series A; thanks to everyone; it has not closed yet.',
    'Proud to announce our Series A. We have not closed yet.',
    'Proud to announce our Series A. The investment is pending approval.',
    'Proud to announce our Series A. The deal has not closed.',
    'Proud to announce our Series A. We are still finalizing terms.',
    'Proud to announce our Series A. The round isn’t closed yet.',
    'Proud to announce our Series A. The round hasn’t closed.',
    "Proud to announce our Series A. The round won't close until March.",
    'Proud to announce our Series A. The round is awaiting regulatory approval.',
    'Thrilled to announce we closed our Series A. The round has not closed.',
    'Proud to announce our Series A. We hope to raise it by March.',
    'Proud to announce our Series A. The round has not been raised.',
    'Proud to announce our Series A. We are raising $10M.',
    'Proud to announce our Series A. We are still raising the rest of the round.',
    'Proud to announce our Series A. We are negotiating the round with investors.',
    'Proud to announce our Series A. The round is ongoing.',
    'Proud to announce our Series A. We are in talks with investors about the round.',
    'Proud to announce our Series A. We are looking to raise $10M.',
    'Proud to announce our Series A. The deal could still fall through.',
    'Proud to announce our Series A. The funding has not been received.',
    'Proud to announce our Series A. The money hasn’t arrived yet.',
    'Proud to announce our Series A. We have not yet raised the full amount.',
    'Proud to announce our Series A. Commitments are not yet signed.',
    'Proud to announce our Series A. We couldn’t have raised this round without our community, but the funding has not been received.',
  ]) assert.equal(shows(quote), false, quote)
})

test('funding proof still requires the requested company and round stage', () => {
  for (const quote of [
    'We’re delighted to announce that Tarnavip has raised a $10M Series A',
    'I’m proud to announce Tarnavip’s $10M Series A',
    'Tarnavip is excited to announce its $10M Series A',
    'Tarnavip is pleased to announce that it raised a $10M Series A',
    'Tarnavip is pleased to announce that the company raised a $10M Series A',
    'Tarnavip is pleased to announce that its Orbelwick Fund has raised a $10M Series A',
    'We are pleased to announce that Orbelwick Fund has raised a $10M Series A',
    'Tarnavip, one of Orbelwick’s investors, is pleased to announce its Series A',
    'Tarnavip, which invested in Orbelwick, is pleased to announce its Series A',
    'Tarnavip, Orbelwick’s lead investor, is pleased to announce its Series A',
    'Tarnavip, an investor in Orbelwick, is pleased to announce its $10M Series A',
    'Tarnavip which backs Orbelwick is pleased to announce its Series A',
    'We are pleased to announce that Orbelwick, backed by Tarnavip, is opening a Series A round',
    'At Tarnavip, we are pleased to announce our Series A',
    'Here at Tarnavip, we are pleased to announce our Series A',
  ]) assert.equal(shows(quote), false, quote)
  assert.equal(shows('Orbelwick is excited to announce its $10M Series B'), false)
  for (const quote of [
    'As Orbelwick’s lead investor, we are pleased to announce its Series A',
    'As Orbelwick’s lead investor, we are pleased to announce the Series A',
    'On behalf of Orbelwick, we are pleased to announce our Series A',
    'We are pleased to announce its Series A',
    'We are pleased to announce their Series A',
    'Proud to announce its Series A',
    'Thrilled to announce their Series A',
  ]) assert.equal(quoteShowsEvent(quote, null, true, 'Tarnavip', 'series a'), false, quote)
  for (const quote of [
    'Tarnavip is pleased to announce that it has backed Orbelwick in its Series A',
    'We are pleased to announce that we funded Orbelwick in its Series A',
  ]) assert.equal(quoteShowsEvent(quote, null, true, 'Tarnavip', 'series a'), false, quote)
  for (const quote of [
    'Tarnavip is pleased to announce that Orbelwick has been funded by returning investors in its Series A',
    'Orbelwick is pleased to announce that it was backed by a returning investor in its Series A',
    'We are pleased to announce that Orbelwick, backed by Tarnavip, has raised a $10M Series A',
  ]) assert.equal(shows(quote), true, quote)
})
