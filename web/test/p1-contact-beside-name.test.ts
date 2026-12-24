import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { discoverContact, discoverEmailLabel, discoverState, PAGE_BESIDE_NAME_EMAIL_LABEL, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const url = 'https://buyer.example/team'
const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: url, email: 'dmr@buyer.example', email_source_url: url, evidence_url: url, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }
const run = (text: string) => researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
  search: async () => [], read: async u => u === url ? { url, title: 'Buyer Offices team', page_age: null, text } : null, mx: async () => true, publish: () => {}, ask: async () => ({ action: 'finish', record }),
})
const rows = (label: string, value = 'dmr@buyer.example') => ({ source_kind: 'discover', name: 'Dana Ruiz', company_domain: 'buyer.example', enrichments: [
  { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Office Manager', source_url: url }, { connector: 'discover', kind: 'email', value, source_url: url, label }] })

test('the label says how the address is tied to the person', () => {
  assert.equal(discoverEmailLabel('dana.ruiz@buyer.example', 'Dana Ruiz'), PAGE_PROVEN_EMAIL_LABEL)
  assert.equal(discoverEmailLabel('MoroM@hcdsb.org', 'Kathleen Moro'), PAGE_BESIDE_NAME_EMAIL_LABEL)
  assert.equal(discoverEmailLabel('drmorgan@clinic.example', 'Dr. Sam Morgan'), PAGE_PROVEN_EMAIL_LABEL)
  assert.equal(discoverEmailLabel('dmr@buyer.example', 'Dana Ruiz'), PAGE_BESIDE_NAME_EMAIL_LABEL, 'initials')
  // a department's mailbox printed next to a person is never theirs
  for (const desk of ['communications@lumen.example', 'facilities@lumen.example', 'purchasing@lumen.example']) assert.equal(discoverEmailLabel(desk, 'Avery Lane'), PAGE_PROVEN_EMAIL_LABEL)
  assert.equal(discoverContact(rows(PAGE_BESIDE_NAME_EMAIL_LABEL, 'communications@buyer.example') as never)?.email ?? null, null)
})

test('an address printed beside the name is that person\'s contact on the card; the same address without that proof is not', () => {
  assert.equal(discoverContact(rows(PAGE_BESIDE_NAME_EMAIL_LABEL) as never)?.email?.address, 'dmr@buyer.example')
  assert.equal(discoverContact(rows(PAGE_PROVEN_EMAIL_LABEL) as never)?.email ?? null, null, 'an address that does not carry the name needs the beside-name proof')
  assert.equal(discoverContact(rows(PAGE_BESIDE_NAME_EMAIL_LABEL, 'info@buyer.example') as never)?.email ?? null, null, 'a shared inbox is never a person\'s contact')
})

test('research keeps a work email printed right beside the person\'s name even when it does not spell the name', async () => {
  const kept = await run('Buyer Offices. Dana Ruiz, Office Manager. dmr@buyer.example. ' + quote)
  assert.equal(kept.person, 'Dana Ruiz'); assert.equal(kept.email, 'dmr@buyer.example'); assert.equal(kept.proof, 'confirmed')
  assert.equal(kept.contact_research?.reason, 'verified_work_email')
})

test('the same address somewhere else on the page, or beside another person, is not hers', async () => {
  const far = await run('Buyer Offices. Dana Ruiz, Office Manager. ' + quote + ' ' + 'Our history spans many years of service to the community. '.repeat(12) + 'Deliveries: dmr@buyer.example.')
  assert.equal(far.email ?? null, null)
  const other = await run('Buyer Offices. Dana Ruiz, Office Manager. ' + quote + ' ' + 'Our history spans many years of service to the community. '.repeat(12) + 'Devon Marsh Reid: dmr@buyer.example.')
  assert.equal(other.email ?? null, null)
})

test('a person\'s address at another domain is ready by email when the company\'s own website prints it, and not when another site does', () => {
  const said = 'Runs weekly catered breakfasts for its forty office employees.'
  // #2198 (owner decision): Ready needs a dated reason, so a fixture meant to be ready carries a recent page date
  const lead = (page: string, address = 'dana.ruiz@parentgroup.example') => ({ source_kind: 'discover', name: 'Dana Ruiz', company_domain: 'buyeroffices.example', fit: 4, intent: 3, signal: said, why: said,
    event_date: new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10), date_status: 'verified', review_reason: null, enrichments: [
      { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Office Manager', source_url: 'https://buyeroffices.example/team' },
      { connector: 'discover', kind: 'email', value: address, source_url: page, label: PAGE_PROVEN_EMAIL_LABEL }, acceptedMailbox(address)] })
  assert.equal(discoverState(lead('https://buyeroffices.example/team', 'dana.ruiz@buyeroffices.example') as never), 'ready_email')
  assert.equal(discoverState(lead('https://buyeroffices.example/team') as never), 'ready_email', 'printed on the company\'s own website')
  assert.equal(discoverState(lead('https://directory.example/buyer-offices') as never), 'no_contact', 'printed only on another site')
})
