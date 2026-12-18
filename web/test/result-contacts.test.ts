import assert from 'node:assert/strict'
import test from 'node:test'
import { contactTotals, resultContacts, type ResultContactLead } from '../app/app/leads/result-contacts.ts'

const site = 'oak.example.ca'
const url = 'https://' + site + '/contact'
const email = 'office@' + site
const published: ResultContactLead = {
  id: 'a', company: 'Oak Dental', company_domain: site, contact: email,
  source_url: url, evidence_excerpt: 'Email us at ' + email,
}
const identity = { connector: 'sitecrawl', kind: 'domain_check', value: site + '|identity_checked', source_url: url }
const line = { connector: 'sitecrawl', kind: 'company_phone', value: '(905) 555-0100', label: 'Company main line', source_url: url, source_date: '2026-12-01' }
const phoneOnly = { ...published, id: 'b', contact: null, enrichments: [identity, line] }

test('one company, one published address and one main line across duplicate results', () => {
  const totals = contactTotals([published, phoneOnly, {
    ...published, id:'c', company:'  OAK   Dental ', contact: email.toUpperCase(),
    enrichments:[identity, { ...line, value:'+19055550100' }],
  }])
  assert.equal(totals.companies, 1)
  assert.equal(totals.emails, 1)
  assert.equal(totals.lines, 1)
  assert.equal(totals.byLead.size, 3)
  assert.equal(totals.byLead.get('b')?.lines[0]?.source, url)
})

test('only displayed, sourced email addresses qualify, including cited contact context', () => {
  const uncited = { ...published, evidence_excerpt: 'General information' }
  assert.equal(resultContacts(uncited).email, null)
  assert.equal(resultContacts({ ...uncited, contact_context: { excerpt: email, source_url: url } }).email, email)
  const proof = { address: email, source_url: url, display_only: true as const }
  assert.equal(resultContacts({ ...phoneOnly, company_first_published_email: proof }).email, email)
  for (const candidate of [
    { ...published, recipient_refused: 'suppressed' },
    { ...published, recipient_refused: 'unreadable' },
    { ...published, email_cannot_receive_mail: true },
    { ...published, source_url: 'javascript:alert(1)' },
    { ...published, quarantined_at: 1 },
    { ...published, review_reason: 'proof_missing' },
    { ...published, contact: 'privacy@oak.example.ca', evidence_excerpt: 'privacy@oak.example.ca' },
    { ...published, enrichments: [{connector:'discover', kind:'email', value:email, source_url:url, suppressed:1}] },
    { ...phoneOnly, company_first_published_email: { ...proof, source_url: 'invalid' } },
    { ...phoneOnly, company_first_published_email: { ...proof, address: 'careers@oak.example.ca' } },
  ]) assert.equal(resultContacts(candidate).email, null)
})

test('no main-line credit for personal, suppressed, unverified or undated numbers', () => {
  for (const enrichments of [
    [line], [identity, {...line, suppressed:1}], [identity, {...line, source_date:null}],
    [identity, {...line, label:'Mobile'}], [identity, {...line, kind:'phone'}],
    [identity, {...line, source_url:'https://other.example/contact'}],
  ]) assert.equal(contactTotals([{ ...phoneOnly, enrichments }]).byLead.size, 0)
  assert.equal(contactTotals([{ ...phoneOnly, quarantined_at:1 }]).lines, 0)
})
