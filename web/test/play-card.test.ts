import { test } from 'node:test'
import assert from 'node:assert/strict'
import { constraintPills, playName, playPace, widenActions } from '../lib/play-card.ts'

test('a play gets a short name from its profile; the request is the fallback', () => {
  assert.equal(playName('Dental practice owners in NYC who opened a new location in the past 90 days, skip chains', { summary: 'Independent dental practices with 2-10 chairs', where: ['NYC'], signals: ['Opened a new location'] }), 'NYC dental practices expanding')
  assert.equal(playName('x', { summary: 'B2B SaaS startups, 10-50 staff', where: ['London, UK'], signals: ['Raised a seed round'] }), 'London saas startups just funded')
  assert.equal(playName('Clinic administrators hiring front-desk staff', { who: ['Clinic administrators'], signals: ['Hiring front-desk staff'] }), 'Clinic administrators hiring')
  assert.equal(playName('Find me founders of fintech companies in Lisbon raising money right now', null), 'Find me founders of fintech companies...')
})

test('pace and status come from the play and a weekly watch on the same request, nothing else', () => {
  const job = { status: 'done', error: null, created_at: Date.UTC(2026, 9, 27) / 1000, query: 'Q' }
  assert.equal(playPace(job, []).status, 'done'); assert.match(playPace(job, []).pace, /^Ran once, /)
  assert.deepEqual(playPace(job, [{ query: 'Q', active: true, next_run_at: Date.UTC(2026, 10, 3) / 1000, paused_reason: null }]).label, 'Live')
  assert.equal(playPace(job, [{ query: 'Q', active: false, next_run_at: null, paused_reason: 'quota_reached' }]).pace, "Weekly, paused: this month's searches are used up")
  assert.equal(playPace(job, [{ query: 'Other', active: true, next_run_at: null, paused_reason: null }]).status, 'done', 'another request\'s watch does not count')
  assert.equal(playPace({ ...job, status: 'running' }, []).status, 'running')
  // The watch list could not be read: the schedule is unknown, never "Ran once".
  const u = playPace(job, null)
  assert.deepEqual([u.label, u.pace.endsWith('schedule unavailable')], ['Done', true]); assert.doesNotMatch(u.pace, /once/i)
  assert.equal(playPace({ ...job, status: 'failed', error: 'no_candidates' }, null).label, 'No results')
  assert.match(playPace({ ...job, status: 'running' }, null).pace, /schedule unavailable/)
  assert.equal(playPace({ ...job, status: 'failed', error: 'cancelled' }, []).label, 'Stopped')
  assert.equal(playPace({ ...job, status: 'failed', error: 'no_candidates' }, []).label, 'No results', 'finding nothing is not a failure')
})

test('pills keep every constraint in a fixed order', () => {
  assert.deepEqual(constraintPills({ who: ['Owner'], where: ['NYC'], window_days: 90, signals: ['Hiring'], exclude: ['chains'] }).map(p => p.text), ['Owner', 'in NYC', 'past 90 days', 'Hiring', 'skip chains'])
})

test('widen actions: one action, to Leads, whose label names what to change; no request text travels in the link', () => {
  // GetFoolish/dazl-qa#6: a search is typed on the home page's form only, so a changed search is a new search there.
  const q = 'Founders of London B2B SaaS startups (10-50 staff) that announced seed funding in the past 90 days and are currently hiring sales staff; skip agencies and recruiters; I need founder contacts.'
  const icp = { summary: 'London B2B SaaS startups that announced seed funding in the past 90 days and are currently hiring sales staff', where: ['London'], sizes: ['10-50 employees'], window_days: 90, signals: ['Seed funding', 'Hiring sales staff'], exclude: ['Agencies', 'Recruiters'], who: ['Founder'] }
  assert.deepEqual(widenActions(q, icp), [{ label: 'New search with a wider window', href: '/app/leads', testid: 'widen-window' }])
  assert.deepEqual(widenActions(q, { ...icp, window_days: 365 }), [{ label: 'New search with another place or signal', href: '/app/leads', testid: 'widen-edit' }], '#1722: place and signal are one button')
  assert.deepEqual(widenActions(q, { ...icp, window_days: 365, where: [] }), [{ label: 'New search with a place or signal', href: '/app/leads', testid: 'widen-edit' }])
  assert.deepEqual(widenActions('  ', icp), [{ label: 'Start a new search', href: '/app/leads', testid: 'widen-new' }])
  assert.deepEqual(widenActions(null, null), [{ label: 'Start a new search', href: '/app/leads', testid: 'widen-new' }])
  for (const c of [undefined, ['older'], ['undated'], ['customer'], ['need']] as const) {
    const a = widenActions(q, icp, c as never)
    assert.equal(a.length, 1); assert.equal(a[0].href, '/app/leads'); assert.ok(!/drop/i.test(a[0].label))
  }
})

test('a wider window is offered only while the saved window is under 180 days', () => {
  assert.deepEqual(widenActions('Dental owners in NYC opening a second office', { window_days: 90, where: ['NYC'] }).map(x => x.label), ['New search with a wider window'])
  assert.deepEqual(widenActions('Dental owners, past 180 days', { window_days: 180 }).map(x => x.label), ['New search with a place or signal'])
  assert.deepEqual(widenActions('Dental owners in the past 365 days', { window_days: 365 }).map(x => x.label), ['New search with a place or signal'])
  assert.deepEqual(widenActions('Dental owners in NYC', { where: ['NYC'] }).map(x => x.label), ['New search with another place or signal'], 'no saved window: nothing is guessed')
})

test('shortened fallback titles cut before a qualifier they cannot show completely', () => {
  const q = 'Leadly (the AI platform for companies that review prospecting)'
  assert.equal(playName(q, null), 'Leadly...')
  assert.equal(playName('Leadly (AI tooling) for outbound sales teams', null), 'Leadly (AI tooling) for outbound sales...')
  assert.equal(playName('Leadly (AI tooling (subject to approval) with more)', null), 'Leadly...')
})
