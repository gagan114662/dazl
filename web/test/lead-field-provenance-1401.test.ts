import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { discoverApprove, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

register('./helpers/tsx-loader.mjs', import.meta.url)
const loadFields = () => import('../app/app/leads/field-provenance.tsx')
const client = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')

const website = 'company.example'
const signalUrl = 'https://news.example/event'
const websiteSource = 'https://company.example/about'
const personSource = 'https://company.example/team'
const emailSource = 'https://company.example/contact'
const email = 'sample.buyer@' + website
const enrichment = (connector: string, kind: string, value: string, source_url: string, label: string | null = null) =>
  ({ connector, kind, value, source_url, label })

test('the card renders website, contact and email provenance next to the fields', () => {
  assert.match(client, /<WebsiteProvenance lead=\{l\}/)
  assert.match(client, /<FieldSource field="Contact" source=/)
  assert.match(client, /<PublishedEmailProvenance lead=\{l\}/)
})

test('a stored website has a distinct provenance link or an explicit missing source', async () => {
  const { WebsiteProvenance } = await loadFields()
  const lead = { company_domain: website, source_url: signalUrl, enrichments: [
    enrichment('sitecrawl', 'domain', website + '|name_probe', websiteSource, 'domain-basis-v1:name_probe'),
  ] }
  const html = renderToStaticMarkup(createElement(WebsiteProvenance, { lead }))
  assert.match(html, /href="https:\/\/company\.example\/about"/)
  assert.doesNotMatch(html, /news\.example|verified/)
  const wrongCompany = { ...lead, enrichments: [
    enrichment('sitecrawl', 'domain', 'other.example|name_probe', 'https://other.example/about', 'domain-basis-v1:name_probe'),
  ] }
  const unsupported = renderToStaticMarkup(createElement(WebsiteProvenance, { lead: wrongCompany }))
  assert.match(unsupported, /Website source unavailable/)
  assert.doesNotMatch(unsupported, /other\.example/)
})

test('contact provenance points to the person page and rejects unsupported URLs', async () => {
  const { FieldSource } = await loadFields()
  const html = renderToStaticMarkup(createElement(FieldSource, { field: 'Contact', source: personSource }))
  assert.match(html, /href="https:\/\/company\.example\/team"/)
  const missing = renderToStaticMarkup(createElement(FieldSource, { field: 'Contact', source: 'javascript:alert(1)' }))
  assert.match(missing, /Contact source unavailable/)
  assert.doesNotMatch(missing, /href=/)
})

test('the published email cites its own page even on a lead with no other people details', async () => {
  const { PublishedEmailProvenance } = await loadFields()
  const lead = { source_kind: 'discover', name: 'Sample Buyer', company_domain: website, source_url: signalUrl,
    contact: null, enrichments: [enrichment('discover', 'email', email, emailSource, PAGE_PROVEN_EMAIL_LABEL)] }
  const html = renderToStaticMarkup(createElement(PublishedEmailProvenance, { lead }))
  assert.match(html, /sample\.buyer@company\.example/)
  assert.match(html, /href="https:\/\/company\.example\/contact"/)
  assert.doesNotMatch(html, /news\.example|verified/)
  const broker = { ...lead, enrichments: [enrichment('hunter', 'email', email, 'https://broker.example/record')] }
  const unsupported = renderToStaticMarkup(createElement(PublishedEmailProvenance, { lead: broker }))
  assert.match(unsupported, /Published work email unavailable/)
  assert.doesNotMatch(unsupported, /broker\.example|sample\.buyer/)
})


test('display-only evidence about another employee never replaces a discovery contact or bypasses a research hold', async () => {
  const { PublishedEmailProvenance, ResearchPublishedEmail } = await loadFields()
  const lead = { source_kind: 'discover', name: 'Sample Buyer', company_domain: website, contact: null,
    company_first_published_email: { address: 'other@' + website, source_url: personSource, display_only: true as const } }
  const missing = renderToStaticMarkup(createElement(PublishedEmailProvenance, { lead }))
  assert.match(missing, /Published work email unavailable/)
  assert.doesNotMatch(missing, /other@|href=/)
  const selected = { ...lead, enrichments: [enrichment('discover', 'email', email, emailSource, PAGE_PROVEN_EMAIL_LABEL)] }
  const html = renderToStaticMarkup(createElement(PublishedEmailProvenance, { lead: selected }))
  assert.match(html, /sample\.buyer@company\.example/)
  assert.doesNotMatch(html, /other@|display only/)
  assert.equal(renderToStaticMarkup(createElement(ResearchPublishedEmail, { lead: { ...selected, review_reason: 'location_mismatch' } })), '')
})

test('a cited discovery email without page proof leaves Approve disabled', () => {
  // fit and a specific reason to contact: a lead needs both to be ready at all (#2197), so the only thing left to decide is the email
  const lead = { source_kind: 'discover', name: 'Sample Buyer', company_domain: website,
    event_date: new Date().toISOString().slice(0, 10), fit: 80, intent: 80, signal: 'Opening a second site this quarter.' }
  const disabled = client.match(/<button onClick=\{\(\) => approveLead\(l\.id\)\} disabled=\{([^}]+)\}/)?.[1]
  assert.ok(disabled)
  const isDisabled = (label: string | null) => {
    const approval = discoverApprove({ ...lead, enrichments: [enrichment('discover', 'email', email, emailSource, label)] })
    return runInNewContext(disabled, { approval, l: { id: 'fixture' }, approving: {}, approved: {} })
  }
  assert.equal(isDisabled(null), true)
  assert.equal(isDisabled(PAGE_PROVEN_EMAIL_LABEL), false)
  // the hold is the missing page proof, not something else about the fixture
  assert.match((discoverApprove({ ...lead, enrichments: [enrichment('discover', 'email', email, emailSource, null)] }) as { reason: string }).reason, /^No email address is published/)
})
