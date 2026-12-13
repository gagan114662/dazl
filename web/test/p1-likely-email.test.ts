import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import type { CheckedLead } from '../lib/discover/check.ts'
import { learnedFormat, likelyEmail } from '../lib/search/likely-email.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { discoverContact, discoverLikelyEmail, discoverState, LIKELY_EMAIL_LABEL } from '../lib/discover/card.ts'

const team = 'https://buyer.example/team'
const staff = 'Our team. Jordan Carroll, Sales Director jordan.carroll@buyer.example. Sam Okafor, Controller sam.okafor@buyer.example. General enquiries info@buyer.example. Dana Ruiz, Office Manager.'
const pages = (text: string, url = team) => [{ url, text }]

test('the format is learned only from addresses the company\'s own website prints beside its people\'s names', () => {
  assert.deepEqual(learnedFormat('buyer.example', pages(staff)), { format: 'first.last', support: 2, learned_from: team, mail_domain: 'buyer.example' })
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages(staff))?.address, 'dana.ruiz@buyer.example')
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages('Jordan Carroll jcarroll@buyer.example. Dana Ruiz, Office Manager.'))?.address, 'druiz@buyer.example')
})

test('nothing is guessed without a printed address to learn from', () => {
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages('Dana Ruiz, Office Manager. Call us.')), null, 'no address on the site')
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages('Dana Ruiz, Office Manager. info@buyer.example sales@buyer.example')), null, 'shared inboxes teach nothing')
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages(staff, 'https://directory.example/buyer')), null, 'another site\'s page teaches nothing')
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages('Jordan Carroll jordan.carroll@other.example')), null, 'another domain\'s addresses teach nothing')
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages('Jordan Carroll jordan.carroll@buyer.example. Sam Okafor sokafor@buyer.example.')), null, 'two formats equally supported: no pattern')
  assert.equal(likelyEmail('Dana', 'buyer.example', pages(staff)), null, 'a bare first name is not a person')
  assert.equal(likelyEmail('Dana Ruiz', 'buyer.example', pages('Our mascot zx81@buyer.example. Jordan Carroll, Sales Director.')), null, 'an address no name explains teaches nothing')
})

const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: team, proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: team, email: null, email_source_url: null, evidence_url: team, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }
const run = (mx: boolean, text = 'Buyer Offices. ' + staff + ' ' + quote) => researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
  search: async () => [], read: async u => u === team ? { url: team, title: 'Buyer Offices team', page_age: null, text } : null, mx: async () => mx, publish: () => {}, ask: async () => ({ action: 'finish', record }) })

test('research records a likely email for a named person with no printed address, only when the domain takes mail', async () => {
  const got = await run(true)
  assert.equal(got.person, 'Dana Ruiz'); assert.equal(got.email ?? null, null, 'never stored as her email')
  assert.equal(got.likely_email, 'dana.ruiz@buyer.example'); assert.equal(got.likely_email_source_url, team)
  assert.equal((await run(false)).likely_email ?? null, null, 'no mail servers: nothing')
  assert.equal((await run(true, 'Buyer Offices. Dana Ruiz, Office Manager. ' + quote)).likely_email ?? null, null, 'no format to learn: nothing')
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
  const runner = fs.readFileSync(new URL('../lib/scan/runner.ts', import.meta.url), 'utf8')
  assert.equal((runner.match(/kind: 'likely_email'|add\('likely_email'/g) ?? []).length, 2, 'stored under its own kind on both save paths')
  assert.doesNotMatch(runner, /add\('email',lead\.likely_email|kind: 'email', value: l\.likely_email/)
})

test('a staff directory that prints a title between the name and the address still teaches the format, at the organisation\'s mail domain', () => {
  const dir = 'https://secondary.board.example/lakeside/contact-us/'
  const text = 'Lakeside C.S.S. Main Office LAKE.school@board.example \n Dana Ruiz Principal RuizD@board.example \n Jordan Carroll Vice-Principal CarrollJ@board.example \n Sam Okafor Vice-Principal OkaforS@board.example \n Robin Vale Head of Guidance'
  assert.deepEqual(learnedFormat('secondary.board.example', [{ url: dir, text }]), { format: 'lastf', support: 3, learned_from: dir, mail_domain: 'board.example' })
  assert.equal(likelyEmail('Robin Vale', 'secondary.board.example', [{ url: dir, text }])?.address, 'valer@board.example')
  // the card shows it: the page that taught the format is on the company's own website
  const lead = { source_kind: 'discover', name: 'Robin Vale', company_domain: 'secondary.board.example', enrichments: [
    { connector: 'discover', kind: 'person', value: 'Robin Vale, Head of Guidance', source_url: dir }, { connector: 'discover', kind: 'likely_email', value: 'valer@board.example', source_url: dir, label: LIKELY_EMAIL_LABEL }] }
  assert.equal(discoverLikelyEmail(lead as never)?.address, 'valer@board.example')
  assert.equal(discoverLikelyEmail({ ...lead, enrichments: [lead.enrichments[0], { ...lead.enrichments[1], source_url: 'https://directory.example/x' }] } as never), null, 'another site\'s page never vouches for another domain\'s address')
  assert.equal(likelyEmail('Robin Vale', 'secondary.board.example', [{ url: dir, text: text.replaceAll('@board.example', '@unrelated.example') }]), null, 'an unrelated mail domain teaches nothing')
})
