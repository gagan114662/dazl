// Contact depth (product call 2026-12-14): a small local business's own published inbox (info@, hello@ ...) read on its own website
// is its contact when no named person's own address is published. It is said as a company inbox, never as the person's address.
import test from 'node:test'
import assert from 'node:assert/strict'
import { COMPANY_INBOX_LABEL, discoverApprove, discoverContact, discoverState, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { companyRouteRow, extractContacts } from '../lib/connectors/sitecrawl.ts'
import { isGenericInbox } from '../lib/outreach/generic-inbox.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'

const site = 'https://capemetal.example/contact'
const said = 'Runs a busy kitchen supply shop in Cape Town for local restaurants.'
const lead = (rows: Record<string, string>[], extra: Record<string, unknown> = {}) => ({ source_kind: 'discover', name: null, company_domain: 'capemetal.example',
  company: 'Cape Metal', source_url: 'https://capemetal.example/about', fit: 4, intent: 3, signal: said, why: said, confidence: 'high',
  event_date: new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10), date_status: 'verified', review_reason: null,
  enrichments: rows.map(r => ({ connector: 'discover', ...r })), ...extra })
const inbox = (value = 'info@capemetal.example', source_url = site) => ({ kind: 'email', value, source_url, label: COMPANY_INBOX_LABEL })
const person = { kind: 'person', value: 'Sean Williams, Owner', source_url: 'https://capemetal.example/about' }

test('published general and office inboxes in different languages stay company contacts, not personal addresses', () => {
  for (const local of ['geral', 'biuro', 'accueil', 'contato', 'oficina', 'receptie']) {
    const email = `${local}@capemetal.example`
    const html = `<a href="mailto:${email}">Email</a>`
    const route = companyRouteRow(extractContacts(html, site, 'capemetal.example'), 'capemetal.example', 1, '2026-12-14')
    assert.equal(route?.value, email, local)
    assert.equal(route?.source_url, site)
    assert.ok(isGenericInbox(email))
    const contact = lead([person, inbox(email)])
    assert.equal(discoverContact(contact as never)?.companyInbox, true)
    assert.equal(discoverContact(contact as never)?.person?.name, 'Sean Williams')
    assert.equal(discoverState(contact as never), 'ready_email')
    for (const hold of [{ event_date: null, date_status: null }, { review_reason: 'source_review_required' }, { quarantined_at: 1 }]) {
      assert.notEqual(discoverState(lead([person, inbox(email)], hold) as never), 'ready_email')
    }
    assert.equal(companyRouteRow(extractContacts(html, 'https://other.example/contact', 'capemetal.example'), 'capemetal.example', 1, '2026-12-14'), null)
    assert.equal(companyRouteRow(extractContacts(html.replace('capemetal.example','other.example'), site, 'capemetal.example'), 'capemetal.example', 1, '2026-12-14'), null)
  }
  for (const desk of ['biuro.rzecznika', 'geral-privacidade', 'oficina+support', 'geraldo', 'contabilidade', 'recrutamento', 'presse', 'support']) {
    const found = extractContacts(`${desk}@capemetal.example`, site, 'capemetal.example')
    assert.equal(companyRouteRow(found, 'capemetal.example', 1, '2026-12-14'), null, desk)
  }
})

test('the company inbox is the email when no named person\'s own address is published, and says so', () => {
  const c = discoverContact(lead([person, inbox()]) as never)
  assert.equal(c?.email?.address, 'info@capemetal.example')
  assert.equal(c?.companyInbox, true)
  assert.equal(c?.person?.name, 'Sean Williams', 'the named person stays on the card')
  const none = discoverContact(lead([inbox()]) as never)
  assert.equal(none?.email?.address, 'info@capemetal.example', 'no person named: the business is still reachable')
  assert.equal(none?.person, null, 'nobody is made up')
})

test('the named person\'s own address wins over a different company inbox', () => {
  const c = discoverContact(lead([person, inbox(), { kind: 'email', value: 'sean@capemetal.example', source_url: site, label: PAGE_PROVEN_EMAIL_LABEL }]) as never)
  assert.equal(c?.email?.address, 'sean@capemetal.example')
  assert.equal(c?.companyInbox, undefined)
})

// Owner ruling (#2251): a mailbox the site prints for several named staff and in its footer is the company's, even when it spells
// one of their names. A lead saved before that ruling may also hold it as the person's own address, from another page.
test('an address the website read keeps as the company inbox stays the company inbox when it is also stored as the person\'s own', () => {
  const shared = 'seanwilliams@capemetal.example'
  const c = discoverContact(lead([person, inbox(shared, 'https://capemetal.example/team'),
    { kind: 'email', value: shared, source_url: 'https://capemetal.example/', label: PAGE_PROVEN_EMAIL_LABEL }]) as never)
  assert.equal(c?.email?.address, shared)
  assert.equal(c?.email?.source, 'https://capemetal.example/team')
  assert.equal(c?.companyInbox, true)
  assert.equal(c?.person?.name, 'Sean Williams')
})

test('an inbox neither at the company\'s own domain nor printed on its own site is not used', () => {
  assert.equal(discoverContact(lead([inbox('info@otherbiz.example', 'https://directory.example/cape-metal')]) as never)?.email ?? null, null)
  assert.equal(discoverContact(lead([inbox('capemetal@gmail.com', 'https://directory.example/cape-metal')]) as never)?.email ?? null, null)
})

test('a shared inbox stored any other way is still not a contact (#1250 unchanged)', () => {
  const c = discoverContact(lead([person, { kind: 'email', value: 'info@capemetal.example', source_url: site, label: PAGE_PROVEN_EMAIL_LABEL }]) as never)
  assert.equal(c?.email ?? null, null)
  assert.equal(c?.sharedInbox, true)
})

test('a dated lead with a company inbox can be approved and is ready by email', () => {
  const l = lead([person, inbox()])
  assert.deepEqual(discoverApprove(l as never), { ok: true })
  assert.equal(discoverState(l as never), 'ready_email')
  // Ready still needs a dated reason (#2198): the inbox does not make an undated lead ready
  assert.notEqual(discoverState(lead([person, inbox()], { event_date: null, date_status: null }) as never), 'ready_email')
})

test('the card says the address is the company inbox', () => {
  const s = leadCardSummary(lead([inbox()]) as never)
  assert.equal(s.contactNoPerson, 'info@capemetal.example (company inbox)')
})

test('the crawl\'s company route is the site\'s own contact inbox, never press, support or careers', () => {
  const at = 1_800_000_000, today = '2026-12-14'
  const row = (value: string, url = site) => companyRouteRow([{ kind: 'email', value, url }], 'capemetal.example', at, today)
  assert.equal(row('info@capemetal.example')?.value, 'info@capemetal.example')
  assert.equal(row('sales@capemetal.example')?.kind, 'company_route')
  for (const desk of ['press@capemetal.example', 'support@capemetal.example', 'careers@capemetal.example', 'billing@capemetal.example']) assert.equal(row(desk), null, desk)
  assert.equal(row('info@othersite.example'), null, 'another site\'s address')
  assert.equal(row('info@capemetal.example', 'https://directory.example/cape-metal'), null, 'printed on another site')
})

// Found on dazl.ai 2026-12-23: five well-matched trades companies print service@, dispatch@ or generalinfo@ on their own site and were
// saved with no email, because only info@, sales@, office@ and the like were read as an inbox.
test('the desk a business prints for its customers is its company inbox; private desks and people are not', () => {
  const read = (local: string, page = site, domain = 'capemetal.example') => companyRouteRow(extractContacts(`<p>Call or write: ${local}@${domain}</p>`, page, 'capemetal.example'), 'capemetal.example', 1, '2026-12-23')?.value ?? null
  for (const desk of ['service', 'dispatch', 'generalinfo', 'general.info', 'estimates', 'quotes', 'ventas', 'vertrieb', 'devis', 'segreteria']) {
    const email = `${desk}@capemetal.example`
    assert.equal(read(desk), email, desk)
    assert.ok(isGenericInbox(email), desk + ' is a desk, never a person')
    const c = discoverContact(lead([person, inbox(email)]) as never)
    assert.equal(c?.companyInbox, true, desk)
    assert.equal(discoverState(lead([person, inbox(email)]) as never), 'ready_email', desk)
  }
  for (const other of ['careers', 'billing', 'support', 'privacy', 'legal', 'accounts', 'service.careers', 'selfservice', 'jason', 'storey', 'shopland', 'noreply']) assert.equal(read(other), null, other)
  assert.equal(read('service', 'https://directory.example/contact'), null, 'printed on another site')
  assert.equal(read('service', site, 'otherbiz.example'), null, 'at another business')
})
