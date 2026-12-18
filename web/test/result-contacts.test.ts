import assert from 'node:assert/strict'
import test from 'node:test'
import { contactTotals, resultContacts, hasResearchContact, researchResultContacts, type ResultContactLead } from '../app/app/leads/result-contacts.ts'
import { COMPANY_INBOX_LABEL, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { contextLabel } from '../lib/outreach/contact-context.ts'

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

const domain = { connector: 'sitecrawl', kind: 'domain', value: site + '|evidence_own_domain', label: 'domain-basis-v1:evidence_own_domain', source_url: url }
const buyer = { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Principal', label: 'named on a public page', source_url: url }
const colleague = { ...buyer, connector: 'sitecrawl', value: 'Jerry Smith, Owner' }
const other = { ...colleague, kind: 'email', value: 'jerry.smith@' + site, retrieved_at: 20 }
const direct = { ...buyer, kind: 'email', value: 'dana.ruiz@' + site, label: PAGE_PROVEN_EMAIL_LABEL }
const inbox = { ...direct, value: email, label: COMPANY_INBOX_LABEL }
const discovery = {
  id: 'd', source_kind: 'discover', company: published.company, company_domain: site, contact: null,
  source_url: url, signal: 'Opening a second dental clinic', evidence_excerpt: null, event_date: null,
  date_status: null, review_reason: null, fit: 4, intent: 4, why: null, icp_match: null,
  enrichments: [domain, buyer, colleague, other],
}

test('a selected buyer cannot inherit a different cited address’s purpose or confirmation', () => {
  const support = 'support@' + site
  const contact_context = { excerpt: 'Technical support requests: ' + support, source_url: url }
  const selected = { ...direct, source_url: 'https://' + site + '/team' }
  for (const contact of [support, other.value]) {
    const lead = { ...discovery, contact, evidence_excerpt: contact, contact_context, enrichments: [buyer, selected] }
    assert.equal(resultContacts(lead).email, direct.value)
    const status = leadCardSummary(lead).contactStatus
    assert.equal(status?.confirmed, false)
    assert.doesNotMatch(status!.text, /Restricted inbox|printed on the cited page/)
  }
})

test('only an address actually crawled for the selected buyer needs a website review', () => {
  const held = { ...other, value: direct.value, retrieved_at: 10 }
  for (const contact of [null, '+1 416 555 0123', other.value]) {
    const lead = { ...discovery, contact, enrichments: [buyer, direct, { ...other, value: 'support@' + site }] }
    assert.equal(resultContacts(lead).email, direct.value)
    assert.doesNotMatch(leadCardSummary(lead).contactStatus!.text, /Restricted inbox/)
    const matched = { ...lead, enrichments: [...lead.enrichments, held] }
    assert.equal(resultContacts(matched).email, null)
    assert.equal(resultContacts({ ...matched, enrichments: [...matched.enrichments, domain] }).email, direct.value)
    assert.deepEqual(leadCardSummary(matched).approve, leadCardSummary(lead).approve)
  }
})

test('same-address restrictions remain effective for the buyer and for an older crawl of their mailbox', () => {
  for (const prefix of ['Submit your application to ', 'Email applications to ']) {
    const context = { excerpt: prefix + direct.value, source_url: url }
    const row = { ...other, value: direct.value, label: contextLabel(context), retrieved_at: 10 }
    const lead = { ...discovery, enrichments: [domain, buyer, direct, other] }
    for (const restricted of [
      { ...lead, contact: direct.value.toUpperCase(), contact_context: context },
      { ...lead, enrichments: [...lead.enrichments, row] },
      { ...lead, enrichments: [...lead.enrichments, row, { ...other, value: direct.value, retrieved_at: 30 }] },
    ]) {
      assert.equal(resultContacts(restricted).email, null)
      assert.match(leadCardSummary(restricted).contactStatus!.text, /Restricted inbox/)
    }
  }
})

test('table and card keep the selected discovery buyer or company inbox when a different colleague was crawled', () => {
  for (const [chosen, expected] of [[[inbox, direct], direct.value], [[inbox], email + ' (company inbox)']] as const) {
    const lead = { ...discovery, enrichments: [...discovery.enrichments, ...chosen] }
    const summary = leadCardSummary(lead)
    assert.equal(resultContacts(lead).email, expected.split(' ')[0])
    assert.equal(summary.contact, buyer.value + ' - ' + expected)
    assert.equal(summary.contactNoPerson, expected)
    assert.notEqual(summary.route?.email, other.value)
  }
})

test('a colleague cannot fill missing discovery email, even when also recorded as a contact or display-only proof', () => {
  for (const lead of [
    discovery,
    { ...discovery, contact: other.value, evidence_excerpt: other.value },
    { ...discovery, enrichments: [domain, buyer], company_first_published_email: { address: other.value, source_url: url, display_only: true as const } },
  ]) {
    assert.equal(contactTotals([lead]).byLead.size, 0)
    const summary = leadCardSummary(lead)
    assert.equal(summary.contact, buyer.value)
    assert.equal(summary.contactNoPerson, null)
    assert.equal(summary.route, null)
    assert.equal(summary.approve.ok, false)
  }
  const withLine = { ...discovery, enrichments: [...discovery.enrichments, identity, line] }
  assert.equal(resultContacts(withLine).email, null)
  assert.equal(resultContacts(withLine).lines[0]?.number, line.value)
})

test('sourced shared inboxes survive discovery promotion and legacy site crawls, without bypassing refusals', () => {
  const crawled = { ...other, value: email }
  const legacy = { ...discovery, source_kind: 'news', enrichments: [domain, crawled] }
  const promoted = { ...discovery, enrichments: [domain, { ...crawled, kind: 'company_route' }, inbox] }
  assert.equal(resultContacts(legacy).email, email)
  assert.equal(resultContacts(promoted).email, email)
  assert.equal(leadCardSummary(promoted).contactNoPerson, email + ' (company inbox)')
  for (const lead of [
    { ...promoted, recipient_refused: 'suppressed' },
    { ...promoted, enrichments: [domain, other, { ...inbox, suppressed: 1 }] },
    { ...promoted, enrichments: [domain, other, inbox, { ...other, kind: 'deliverability', value: email + '|rejected' }] },
    { ...promoted, enrichments: [domain, other, { ...inbox, source_url: 'javascript:alert(1)' }] },
  ]) assert.equal(resultContacts(lead).email, null)
})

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

test('undated discovery contacts remain display-only in the research list', () => {
  const lead = { ...discovery, enrichments: [domain, buyer, direct, { ...identity, label: null }, line] }
  const ids = new Set([lead.id])
  assert.equal(hasResearchContact(lead), true)
  const totals = contactTotals([lead], ids)
  assert.equal(totals.byLead.get(lead.id)?.email, direct.value)
  assert.equal(totals.byLead.get(lead.id)?.lines[0]?.source, url)
  assert.equal(leadCardSummary(lead).approve.ok, false)
  assert.equal(researchResultContacts({ ...lead, enrichments: [domain, inbox] }).email, email)
  assert.equal(hasResearchContact({ ...lead, enrichments: [identity, line] }), true)
  assert.equal(hasResearchContact(discovery), false, 'a colleague’s address cannot fill the row')
})

test('the research tab cannot promote other holds, suppressed facts or unsupported contact routes', () => {
  const lead = { ...discovery, enrichments: [domain, buyer, direct, { ...identity, label: null }, line] }
  for (const candidate of [
    { ...lead, source_kind: 'news', timing: 'unconfirmed' },
    { ...lead, enrichments: [...lead.enrichments, { connector: 'discover', kind: 'qualification', value: 'MATCH 98/100' }] },
    { ...lead, window_held: true }, { ...lead, gate_held: true }, { ...lead, review_reason: 'research_unverified' },
    { ...lead, quarantined_at: 1 }, { ...lead, recipient_refused: 'suppressed' },
    { ...lead, enrichments: [domain, buyer, { ...direct, suppressed: 1 }] },
    { ...lead, enrichments: [identity, line, { ...line, suppressed: 1 }] },
    { ...lead, enrichments: [identity, { ...line, source_date: null }] },
    { ...lead, enrichments: [domain, buyer, { ...direct, source_url: 'javascript:alert(1)' }] },
    { ...lead, enrichments: [domain, buyer, direct], email_cannot_receive_mail: true },
    { ...lead, enrichments: [domain, buyer, { ...direct, label: 'likely email' }] },
  ]) {
    assert.equal(hasResearchContact(candidate), false)
    assert.equal(contactTotals([candidate], new Set([lead.id])).byLead.size, 0)
  }
  assert.equal(contactTotals([published], new Set()).emails, 1, 'ordinary tab still uses the regular projection')
})
