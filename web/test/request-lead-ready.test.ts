// A public request (a person asking for the service) that says how to answer it is a reachable lead: the route is the post itself.
// It was counted as "no contact yet" because the only ready states were a verified work email and a matched LinkedIn profile.
import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverState, discoverReady, discoverCounts, discoverCountsLine, DISCOVER_STATE_LABEL, type DiscoverStateLead } from '../lib/discover/card.ts'
import { discoverStoredSql } from '../lib/discover/state-db.ts'

// the stored shape of a request lead (prod search "house cleaner Oakville"): no company site, no named company contact. #2198 (owner
// decision): Ready needs a dated reason, so the request carries the day it was posted; an undated request stays in research (below).
const request = (o: object = {}) => ({ id: 'l1', source_kind: 'discover', name: '', company: 'Nikki R · request on housekeeper.example', company_domain: null, source_url: 'https://housekeeper.example/jobs/1', review_reason: null, quarantined_at: null, event_date: new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10), timing_note: null, fit: 4, intent: 3, event_date_proof: null, why: 'Looking for a reliable housekeeper for our Oakville home twice a week', signal: 'Looking for a reliable housekeeper for our Oakville home twice a week',
  enrichments: [{ connector: 'discover', kind: 'request_reply', value: 'Reply through the post on housekeeper.example.', source_url: 'https://housekeeper.example/jobs/1', label: null }], ...o }) as unknown as DiscoverStateLead

test('a request with a reply route is ready: the person can be answered on their post', () => {
  assert.equal(discoverState(request()), 'ready_request')
  assert.equal(discoverReady('ready_request'), true)
  assert.match(DISCOVER_STATE_LABEL.ready_request, /reply/i)
})
test('a request is not ready without a reply route, when rejected, or when it is not a discovery lead', () => {
  assert.notEqual(discoverState(request({ enrichments: [] })), 'ready_request')
  assert.notEqual(discoverState(request({ enrichments: [{ connector: 'discover', kind: 'request_reply', value: '  ', source_url: null, label: null }] })), 'ready_request')
  assert.equal(discoverState(request({ quarantined_at: 1 })), 'rejected')
  assert.notEqual(discoverState(request({ source_kind: 'scan' })), 'ready_request')
  assert.equal(discoverState(request({ why: null, signal: null })), 'research', 'a request with no reason to contact stays held like any lead')
  assert.equal(discoverState(request({ event_date: null })), 'research', 'a request whose post shows no date stays in research (#2198)')
})
test('the counts say how many are ready on their post, and the total is the sum of its parts', () => {
  const c = discoverCounts(['ready_request', 'ready_request', 'ready_linkedin', 'ready_email', 'no_contact'])
  assert.deepEqual([c.found, c.ready, c.ready_request, c.ready_email, c.ready_linkedin, c.no_contact], [5, 4, 2, 1, 1, 1])
  assert.match(discoverCountsLine(c), /4 ready \(1 by email, 1 on LinkedIn, 2 by replying to their post\)/)
  assert.match(discoverCountsLine(discoverCounts(['ready_email', 'ready_linkedin'])), /2 ready \(1 by email, 1 on LinkedIn\)/, 'unchanged without requests')
  assert.match(discoverCountsLine(discoverCounts(['ready_email'])), /1 ready by verified work email/, 'unchanged')
})
test('the stored rows every counter reads include the reply route', () => { assert.match(discoverStoredSql(1), /'request_reply'/) })
