import test from 'node:test'
import assert from 'node:assert/strict'
import { followupAsk } from '../lib/outreach/followups.ts'
import { emptyLeadsMessage, scoreLabel } from '../lib/scan/leads-view.ts'

test('followupAsk: connected Gmail + switch off asks for the switch, not a reconnect', () => {
  assert.equal(followupAsk({ enabled: false, account: 'me@gmail.com' }), 'switch')
})

test('followupAsk: no Gmail connection asks to connect', () => {
  assert.equal(followupAsk({ enabled: false, account: null }), 'connect')
})

test('followupAsk: follow-ups on asks for nothing', () => {
  assert.equal(followupAsk({ enabled: true, account: 'me@gmail.com' }), 'none')
  assert.equal(followupAsk({ enabled: true, account: null }), 'none')
})

// #2037: where automatic sending is not available (the beta) there is no switch to ask for and nothing to connect for, and a
// follow-ups setting saved on before the beta does not run either.
test('followupAsk: automatic sending not available says so, whatever the switch or the connection', () => {
  assert.equal(followupAsk({ enabled: true, account: 'owner@seller.example', hold: 'not_available' }), 'unavailable')
  assert.equal(followupAsk({ enabled: false, account: 'owner@seller.example', hold: 'not_available' }), 'unavailable')
  assert.equal(followupAsk({ enabled: false, account: null, hold: 'not_available' }), 'unavailable')
  assert.equal(followupAsk({ enabled: false, account: 'owner@seller.example', hold: 'followups_off' }), 'switch')
})

test('emptyLeadsMessage: done scan with fit-hidden leads says so instead of "no leads"', () => {
  assert.equal(emptyLeadsMessage('done', 0, 2), 'The scan found nothing above your fit bar - 2 lower-fit leads are hidden below.')
  assert.equal(emptyLeadsMessage('done', 0, 1), 'The scan found nothing above your fit bar - 1 lower-fit lead is hidden below.')
})

test('emptyLeadsMessage: done scan with truly nothing keeps the honest line', () => {
  assert.equal(emptyLeadsMessage('done', 0, 0), 'The scan finished with no leads.')
})

test('emptyLeadsMessage: done scan whose leads all need review says so instead of "no leads"', () => {
  assert.equal(emptyLeadsMessage('done', 0, 0, 1), 'No leads passed verification. 1 needs your review below.')
  assert.equal(emptyLeadsMessage('done', 0, 0, 2), 'No leads passed verification. 2 need your review below.')
  // Fit-hidden still wins when both apply - the hidden toggle sits right above.
  assert.equal(emptyLeadsMessage('done', 0, 2, 1), 'The scan found nothing above your fit bar - 2 lower-fit leads are hidden below.')
  assert.equal(emptyLeadsMessage('running', 0, 0, 1), 'This scan is still running. Each lead shows up here as soon as its research confirms it.')
})

test('emptyLeadsMessage: not done yet, and never shown over a non-empty list', () => {
  assert.equal(emptyLeadsMessage('pending', 0, 0), 'This scan is queued and has not started yet. Leads appear here after it runs.')
  assert.equal(emptyLeadsMessage('running', 0, 0), 'This scan is still running. Each lead shows up here as soon as its research confirms it.')
  assert.equal(emptyLeadsMessage('enriching', 0, 0, 3), 'This scan is finishing contact and fit checks. Ready leads will appear here when those checks finish.')
  assert.equal(emptyLeadsMessage('done', 3, 2), null)
})

test('scoreLabel: a zero-match lead is labelled plainly instead of showing a high score', () => {
  assert.equal(scoreLabel(95, 0, 3), 'not a match')
  assert.equal(scoreLabel(95, 0), 'match check failed')
  assert.equal(scoreLabel(95, 0, null), 'match check failed')
})

test('scoreLabel (#198): a graded lead shows its grade, never the discovery score; ungraded shows relevance labelled as such', () => {
  assert.equal(scoreLabel(85, 4, 0), 'match 4/5, no reason to contact now confirmed') // the #198 case: displayed 85 with intent 0
  assert.equal(scoreLabel(95, 1), 'match 1/5')
  assert.equal(scoreLabel(40, 5, 3), 'match 5/5, reason to contact now 3/5')
  assert.equal(scoreLabel(72, null), 'possible match 72 (not checked)')
})

test('emptyLeadsMessage: a running, loading or failed scan never says "No leads yet. Run a scan."', () => {
  for (const st of ['pending', 'running', 'loading', 'failed']) assert.doesNotMatch(emptyLeadsMessage(st, 0, 0) ?? '', /Run a scan/)
  assert.match(emptyLeadsMessage('running', 0, 0) ?? '', /still running/)
  assert.equal(emptyLeadsMessage('', 0, 0), 'No leads yet. Run a scan.')
})

test('scoreLabel: hand-saved and job-feed leads are not graded, not given the column default', () => {
  assert.equal(scoreLabel(50, null, null, 'hiring_feed'), 'not graded')
  assert.equal(scoreLabel(50, null, null, 'manual_source'), 'not graded')
  assert.equal(scoreLabel(50, null, null, null), 'possible match 50 (not checked)')
  assert.equal(scoreLabel(80, 4, 3, 'hiring_feed'), 'match 4/5, reason to contact now 3/5') // #198: a graded lead shows its grade
})

test('quoteNote: a found literal check is not erased by blanket unverified wording', async () => {
  const { quoteNote } = await import('../lib/scan/leads-view.ts')
  assert.match(quoteNote(true).prefix, /found on the page by a literal check/)
  assert.match(quoteNote(true).confirmed, /literal check/)
  assert.equal(quoteNote(false).prefix, 'Unconfirmed quote: ')
  assert.equal(quoteNote(undefined).confirmed, 'confirmed by you - dazl did not verify the quote')
})

test('a running scan is re-read every 2.5 s so the first lead shows quickly; a queued or finishing one every 5 s', async () => {
  const { scanPollMs } = await import('../lib/scan/leads-view.ts')
  assert.equal(scanPollMs('running'), 2500)
  for (const s of ['pending', 'enriching', 'loading']) assert.equal(scanPollMs(s), 5000)
})

test('a short status outage gets about 15 s of failed reads before the error, at either poll speed', async () => {
  const { scanPollMs, statusFailLimit } = await import('../lib/scan/leads-view.ts')
  assert.equal(statusFailLimit('running'), 6)
  assert.equal(statusFailLimit('pending'), 3)
  for (const s of ['running', 'pending', 'enriching']) assert.ok(statusFailLimit(s) * scanPollMs(s) >= 15000)
})
