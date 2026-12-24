import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { discoverContact, discoverLikelyEmail, discoverState, LIKELY_EMAIL_LABEL } from '../lib/discover/card.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const team = 'https://buyer.example/team'
const staff = 'Our team. Jordan Carroll, Sales Director jordan.carroll@buyer.example. Sam Okafor, Controller sam.okafor@buyer.example. General enquiries info@buyer.example. Dana Ruiz, Office Manager.'

const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: team, proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: team, email: null, email_source_url: null, evidence_url: team, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }
test('#2249 new searches keep the sourced buyer without guessing an address from colleagues’ published addresses', async () => {
  const received = await researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [], read: async url => url === team ? { url, title: `${seed.company} team`, page_age: null, text: `${seed.company}. ${staff} ${quote}` } : null,
    mx: async () => true, publish: () => {}, ask: async () => ({ action: 'finish', record }),
  })
  assert.deepEqual({ proof: received.proof, person: received.person, email: received.email ?? null, guess: received.likely_email ?? null },
    { proof: 'confirmed', person: record.person, email: null, guess: null })
})

test('a likely email is shown as likely and is never a verified contact, a recipient or a reason a lead is ready', () => {
  // #2198 (owner decision): Ready needs a dated reason, so a fixture meant to be ready carries a recent page date
  const lead = { source_kind: 'discover', name: 'Dana Ruiz', company_domain: 'buyer.example', fit: 4, intent: 3, signal: quote, why: quote, event_date: new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10), date_status: 'verified', review_reason: null, enrichments: [
    { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Office Manager', source_url: team },
    { connector: 'discover', kind: 'likely_email', value: 'dana.ruiz@buyer.example', source_url: team, label: LIKELY_EMAIL_LABEL }] }
  assert.deepEqual(discoverLikelyEmail(lead as never), { address: 'dana.ruiz@buyer.example', label: 'Likely email — not verified' })
  assert.equal(discoverContact(lead as never)?.email ?? null, null)
  assert.equal(discoverState(lead as never), 'no_contact')
  assert.match(LIKELY_EMAIL_LABEL, /not verified/)
})

test('a likely email on the card is vouched for only by a page on the lead\'s own website', () => {
  const dir = 'https://secondary.board.example/lakeside/contact-us/'
  // the card shows it only when the page that printed it is on the company's own website
  const lead = { source_kind: 'discover', name: 'Robin Vale', company_domain: 'secondary.board.example', enrichments: [
    { connector: 'discover', kind: 'person', value: 'Robin Vale, Head of Guidance', source_url: dir }, { connector: 'discover', kind: 'likely_email', value: 'valer@board.example', source_url: dir, label: LIKELY_EMAIL_LABEL }] }
  assert.equal(discoverLikelyEmail(lead as never)?.address, 'valer@board.example')
  assert.equal(discoverLikelyEmail({ ...lead, enrichments: [lead.enrichments[0], { ...lead.enrichments[1], source_url: 'https://directory.example/x' }] } as never), null, 'another site\'s page never vouches for another domain\'s address')
})
