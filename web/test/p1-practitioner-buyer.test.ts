import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifyContact } from '../lib/discover/enrich.ts'
import { discoverState } from '../lib/discover/card.ts'

// Owner decision 2026-12-13: at a small practice or firm the practitioner who owns it (owner, partner, principal, or the person
// the business is named after) is the buyer, and is ready to contact once there is a work email or a LinkedIn profile.
const page = { url: 'https://fixturepractice.example/our-team', title: 'Our team | Fixture Practice', text: 'Fixture Practice has cared for families since 2004.\n\nMeet the team\n\nJordan Fixture, Principal Practitioner. Jordan founded Fixture Practice in 2004.\n\nSam Helper, Receptionist.' }
const lead = { company: 'Fixture Practice', person: null, title: null, domain: null, evidence_url: page.url } as unknown as Parameters<typeof verifyContact>[0]
const proposed = (title: string) => ({ domain: 'fixturepractice.example', person: 'Jordan Fixture', title, person_source_url: page.url, email: null, email_source_url: null, linkedin_url: null }) as unknown as Parameters<typeof verifyContact>[1]

test('a practitioner named with their own title on the practice\'s own page is a verified person', () => {
  const got = verifyContact(lead, proposed('Principal Practitioner'), new Map([[page.url, page]]) as never)
  assert.equal(got.person, 'Jordan Fixture'); assert.equal(got.title, 'Principal Practitioner'); assert.equal(got.domain, 'fixturepractice.example')
})

test('a title the page does not print beside the name is still refused', () => {
  const got = verifyContact(lead, proposed('Owner'), new Map([[page.url, page]]) as never)
  assert.equal(got.person, null)
})

test('such a person with a LinkedIn profile is ready to contact; without a route they are not', () => {
  const base = { id: 'a'.repeat(24), source_kind: 'discover', name: 'Jordan Fixture', company: 'Fixture Practice', company_domain: 'fixturepractice.example', signal: 'Fixture Practice has cared for families since 2004.', source_url: page.url, fit: 4, quarantined_at: null, review_reason: null }
  const person = { connector: 'discover', kind: 'person', value: 'Jordan Fixture, Principal Practitioner', label: 'named on a public page', source_url: page.url }
  const profile = { connector: 'discover', kind: 'linkedin', value: 'https://www.linkedin.com/in/jordan-fixture', label: 'linked from a public page', source_url: 'https://www.linkedin.com/in/jordan-fixture' }
  assert.equal(discoverState({ ...base, enrichments: [person, profile] } as never), 'ready_linkedin')
  assert.equal(discoverState({ ...base, enrichments: [person] } as never), 'no_contact')
})

test('the research brief states the rule for any business, naming no profession, town or country', () => {
  const src = readFileSync(new URL('../lib/search/buyer-research-agent.ts', import.meta.url), 'utf8')
  const rule = /At a small practice, firm or owner-run business[^`]*?Do not finish without a person when a page you read names one of these\./.exec(src)?.[0] ?? ''
  assert.ok(rule.length > 100, 'the rule is in the brief')
  assert.match(rule, /owner, founder, partner or principal, or whose own name is the name of the business/)
  assert.match(rule, /an employed practitioner who is none of these is not the decision-maker/)
  assert.doesNotMatch(rule, /dentist|dental|doctor|physician|accountant|\bcpa\b|lawyer|veterinar/i)
})
