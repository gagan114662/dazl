// GetFoolish/dazl-qa#2 (owner decision 2026-12-08): the "Tell me when plans open" box and the refusal notice that
// mounts it, RENDERED from the component files the pages mount (react-dom/server) and read in the HTML that comes out.
// Not a browser: the press itself (the POST and the change to the confirmed state) is covered by the route tests and
// the wiring test; layout and a human look at the live page are still owed.
// Runs under test/helpers/app-tsx-loader.mjs (node --test cannot strip .tsx).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import PlanInterestBox from '../../app/app/plan-interest-box.tsx'
import TrialRefusalNotice from '../../app/app/trial-refusal-notice.tsx'

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
const OPEN = { registered: false, email: 'ana@example.test' }, DONE = { registered: true, email: 'ana@example.test' }
const DEAD_END = /no other way to run a search/i

test('the box, not yet pressed: heading, one line naming the account address, one button, no field', () => {
  const html = renderToStaticMarkup(h(PlanInterestBox, { show: true, state: OPEN, reason: 'attempts_cap' }))
  assert.match(html, /data-testid="plan-interest"/)
  assert.match(html, /data-state="open"/)
  assert.equal(text(html), 'Tell me when plans open We will email ana@example.test once when paid plans open. Nothing else. Email me when plans open')
  assert.equal(html.match(/<button /g)?.length, 1)
  assert.doesNotMatch(html, /<input|<textarea|<select|<form/)
})

test('the box, already pressed on an earlier visit: the confirmation, and no button', () => {
  const html = renderToStaticMarkup(h(PlanInterestBox, { show: true, state: DONE, reason: 'attempts_cap' }))
  assert.match(html, /data-state="confirmed"/)
  assert.equal(text(html), "Tell me when plans open We will email you at ana@example.test when plans open. Don't email me")
  assert.equal(html.match(/<button /g)?.length, 1, 'the way to withdraw, and nothing else to press')
  assert.match(html, /data-testid="plan-interest-withdraw"/)
})

test('the box before the usage read answers: still there, without naming an address it does not know', () => {
  const html = renderToStaticMarkup(h(PlanInterestBox, { show: true, state: null }))
  assert.equal(text(html), "Tell me when plans open We will email your account's address once when paid plans open. Nothing else. Email me when plans open")
})

test('not shown: nothing is rendered', () => {
  assert.equal(renderToStaticMarkup(h(PlanInterestBox, { show: false, state: OPEN })), '')
})

test('a final refusal without billing shows the box and not the dead-end sentence', () => {
  for (const reason of ['attempts_cap', 'account_total_cap', 'domain_used']) {
    const html = renderToStaticMarkup(h(TrialRefusalNotice, { reason, query: 'q', billing: false, planInterest: OPEN }))
    assert.match(html, /data-testid="plan-interest"/, reason)
    assert.doesNotMatch(text(html), DEAD_END, reason)
    assert.match(text(html), /No paid plan can be bought yet: leave your email and we will tell you when one can\. Questions: support@dazl\.ai\. Tell me when plans open We will email ana@example\.test once when paid plans open\. Nothing else\. Email me when plans open$/, reason)
  }
})

test('the same refusal after the press, on a later visit: the confirmed box', () => {
  const html = renderToStaticMarkup(h(TrialRefusalNotice, { reason: 'attempts_cap', query: 'q', billing: false, planInterest: DONE }))
  assert.match(html, /data-testid="plan-interest" data-state="confirmed"/)
  assert.match(text(html), /We will email you at ana@example\.test when plans open\. Don't email me$/)
})

test('with billing available: the sentence about Pro, and no box', () => {
  for (const reason of ['attempts_cap', 'account_total_cap', 'domain_used']) {
    const html = renderToStaticMarkup(h(TrialRefusalNotice, { reason, query: 'q', billing: true, planInterest: OPEN }))
    assert.doesNotMatch(html, /data-testid="plan-interest"/, reason)
    assert.doesNotMatch(text(html), /Tell me when plans open|leave your email/, reason)
    assert.match(text(html), /the Pro plan lifts the monthly scan limit/, reason)
  }
})

test('a refusal that resets or has its own step shows no box', () => {
  for (const reason of ['google_required', 'global_daily_cap', 'not_configured', 'ip_throttle', 'something_new']) {
    const html = renderToStaticMarkup(h(TrialRefusalNotice, { reason, query: 'q', billing: false, planInterest: OPEN }))
    assert.doesNotMatch(html, /data-testid="plan-interest"/, reason)
  }
})
