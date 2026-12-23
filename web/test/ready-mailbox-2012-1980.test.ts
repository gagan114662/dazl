import assert from 'node:assert/strict'
import { test } from 'node:test'
import { discoverCounts, discoverNotReady, discoverState, discoverStateBeforeRouting, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { deliverabilityBlocked } from '../lib/outreach/contact-route.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'

const domain = 'birchwoodtax.example'
const buyer = 'Dana Ruiz'
const address = `dana.ruiz@${domain}`
const team = `https://${domain}/team`
const now = Math.floor(Date.now() / 1000)
const dated = {
  source_kind: 'discover', name: buyer, company: 'Birchwood Tax', company_domain: domain,
  source_url: `https://${domain}/careers`, signal: 'Hiring a Senior Staff Accountant in Calgary',
  event_date: new Date((now - 86400) * 1000).toISOString().slice(0, 10), event_date_proof: 'page_bound' as const,
  fit: 4, intent: 4, why: 'The practice is hiring a Senior Staff Accountant to expand its advisory team.',
  contact: null, evidence_excerpt: 'Hiring a Senior Staff Accountant in Calgary', date_status: null, review_reason: null, icp_match: null,
}
const person = { kind: 'person', connector: 'discover', value: `${buyer}, Managing Partner`, source_url: team, label: null }
const published = { kind: 'email', connector: 'discover', value: address, label: PAGE_PROVEN_EMAIL_LABEL, source_url: team }
const checked = (mailbox: string, verdict: string, at = now) => ({
  kind: 'deliverability', connector: 'scan:deliverability', value: `${mailbox}|${verdict}`, retrieved_at: at, source_url: team, label: null,
})

// A domain can provide routing without verifying who will receive mail.
test('#1980 a published work address needs mail routing or exact acceptance', () => {
  for (const [label, rows] of [
    ['no check', []],
    ['catch-all', [checked(address, 'catch_all')]],
    ['a colleague accepted', [checked(`sara.chen@${domain}`, 'accepted')]],
  ] as const) {
    const lead = { ...dated, enrichments: [person, published, ...rows] }
    assert.equal(discoverState(lead), 'no_contact', label)
    assert.equal(discoverNotReady(lead), 'work email not confirmed', label)
  }
  assert.equal(discoverState({ ...dated, enrichments: [person, published, checked(address, 'accepted')] }), 'ready_email')
  assert.equal(discoverState({ ...dated, enrichments: [person, published, checked(`@${domain}`, 'mx_found')] }), 'ready_email')
})

// Owner decision 2026-12-23: a running scan's second-round decision counts an address whose routing it has not saved yet.
test('#1980 before routing is saved only the second-round decision counts the address, and a saved non-positive result never does', () => {
  const unsaved = { ...dated, enrichments: [person, published] }
  assert.equal(discoverStateBeforeRouting(unsaved), 'ready_email')
  assert.equal(discoverState(unsaved), 'no_contact')
  for (const [label, row] of [
    ['no mail server', checked(`@${domain}`, 'no_mx')],
    ['catch-all', checked(address, 'catch_all')],
    ['rejected', checked(address, 'rejected')],
  ] as const) assert.equal(discoverStateBeforeRouting({ ...dated, enrichments: [person, published, row] }), 'no_contact', label)
  assert.equal(discoverStateBeforeRouting({ ...dated, enrichments: [person, published, checked(`@${domain}`, 'mx_found')] }), 'ready_email')
  // Unsaved routing lifts only the routing rule: the do-not-contact list, page proof and the buyer's role still decide.
  for (const [label, rows] of [
    ['on the do-not-contact list', [person, { ...published, suppressed: 1 }]],
    ['found on a public page, not a proof page', [person, { ...published, label: 'published on a public page' }]],
    ['an assistant, not the buyer', [{ ...person, value: `${buyer}, Executive Assistant` }, published]],
  ] as const) assert.equal(discoverStateBeforeRouting({ ...dated, enrichments: [...rows] }), 'no_contact', label)
})

test('#1980 an accepted published alternate for the buyer becomes the displayed Ready mailbox', () => {
  const alternate = `druiz@${domain}`
  const lead = { ...dated, enrichments: [person, published, { ...published, value: alternate }, checked(address, 'rejected'), checked(alternate, 'accepted')] }
  assert.equal(discoverState(lead), 'ready_email')
  assert.equal(leadCardSummary(lead).route?.email, alternate)
})

test('#1980 a new refusal or catch-all cannot be treated as a confirmed mailbox', () => {
  const old = checked(address, 'accepted', now - 60)
  for (const [verdict, reason] of [['rejected', "email can't receive mail"], ['catch_all', 'work email not confirmed']] as const) {
    const lead = { ...dated, enrichments: [person, published, old, checked(address, verdict)] }
    assert.equal(discoverNotReady(lead), reason)
  }
})

test('#2012 a public request is still answerable but never counts as Ready', () => {
  const post = { ...dated, enrichments: [person, { kind: 'request_reply', connector: 'discover', value: 'Please reply on the post.', source_url: 'https://www.linkedin.com/feed/update/urn:li:activity:123456/' }] }
  const counts = discoverCounts([discoverState(post)])
  assert.equal(counts.ready, 0)
  assert.equal(counts.ready_request, 1)
})

test('#2012 an unconfirmed address does not hide the manual LinkedIn route', () => {
  const profile = 'https://www.linkedin.com/in/dana-ruiz/'
  const lead = { ...dated, enrichments: [person, published, { kind: 'linkedin', connector: 'discover', value: profile, source_url: team, label: null }] }
  assert.equal(discoverCounts([discoverState(lead)]).ready, 0)
  assert.equal(leadCardSummary(lead).linkedin?.profile, profile)
})


test('#1980 a recovered domain clears an older domain refusal, not an exact mailbox refusal', () => {
  const domainEvidence = [checked(`@${domain}`, 'no_mx', now - 60), checked(`@${domain}`, 'mx_found')]
  const recovered = { ...dated, enrichments: [person, published, ...domainEvidence] }
  assert.equal(discoverNotReady(recovered), null)
  assert.equal(deliverabilityBlocked(address, recovered.enrichments), false)
  const rejected = { ...dated, enrichments: [...recovered.enrichments, checked(address, 'rejected', now - 60)] }
  assert.equal(discoverNotReady(rejected), "email can't receive mail")
  assert.equal(deliverabilityBlocked(address, rejected.enrichments), true)
})
