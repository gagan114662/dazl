import assert from 'node:assert/strict'
import test from 'node:test'
import { composeDraftCopy } from '../lib/outreach/draft-copy.ts'

const lead = { name: 'Ji Chen', company: 'Blue Lake Ltd.', confidence: 90, signal_kind: 'news', signal: 'Office expansion' }
const seller = 'Example Seller'
const positioning = 'Desk booking software'

test('#1710 an abbreviated company headline cannot leak an unverified source date or future claim', () => {
  for (const evidence_excerpt of [
    'October 30, 2026, Blue Lake to Open a New Office',
    '2026-10-30 — Blue Lake to Open a New Office',
    'Blue Lake to Open a New Office',
  ]) {
    const { body } = composeDraftCopy({ ...lead, evidence_excerpt }, seller, positioning)
    assert.match(body, /I saw the news about Blue Lake Ltd\.(?!\.)/)
    assert.doesNotMatch(body, /October|2026|to Open|opened/i)
  }
})

test('#1710 a verified date appears once and an unverified leading source date stays out of a factual sentence', () => {
  const event = { ...lead, event_date: '2025-10-30', evidence_excerpt: 'October 30, 2025, Blue Lake opened a second office.' }
  assert.doesNotMatch(composeDraftCopy(event, seller, positioning).body, /October|2025/)
  const { body } = composeDraftCopy({ ...event, event_date_proof: 'page_bound' }, seller, positioning)
  assert.match(body, /I saw that on October 30, 2025, Blue Lake opened a second office\./)
  assert.equal(body.match(/October/g)?.length, 1)
})

test('#1710 addresses and unschemed source links stay out of a draft, including subject and greeting', () => {
  const { body, subject } = composeDraftCopy({
    ...lead, name: 'ji@blue.example', evidence_excerpt: 'Blue Lake opened a second office.\nblue.example/news\npress@blue.example',
  }, seller, 'Desk booking software\nseller.example/learn')
  assert.match(body, /^Hi there,/)
  assert.match(body, /Blue Lake opened a second office\./)
  assert.match(body, /desk booking software\./)
  assert.doesNotMatch(body + subject, /@|\.example/)
})

test('#1710 an optional rewrite cannot replace the clean template with provenance', async () => {
  const { parseDraftOutput } = await import('../lib/outreach/draft-llm.ts')
  for (const line of [
    'Saved excerpt from this public page',
    "I'm writing to the contact address published on the site.",
    'Source: blue.example/news',
    'Contact ji@blue.example',
    'About Example Seller: Desk booking software',
  ]) {
    assert.equal(parseDraftOutput('Subject: Quick question\n\nHi Ji,\n\n' + line + '\n\nThanks,'), null)
    assert.equal(parseDraftOutput('Subject: ' + line + '\n\nHi Ji,\n\nWould it help to compare notes?'), null)
  }
  assert.ok(parseDraftOutput('Subject: Quick question\n\nHi Ji,\n\nI saw that Blue Lake Ltd. opened a second office.\n\nThanks,'))
})

test('#1710 product names with a dot remain valid offers and evidence', () => {
  for (const product of ['Node.js', 'Next.js', 'React.js']) {
    const { body } = composeDraftCopy({ ...lead, evidence_excerpt: 'Blue Lake added ' + product + ' support.' }, seller, product)
    assert.ok(body.includes('Blue Lake added ' + product + ' support.'), body)
    assert.ok(body.includes('we offer ' + product + '.'), body)
  }
})

test('#1710 punctuation cannot hide links or internal seller labels', async () => {
  const { parseDraftOutput } = await import('../lib/outreach/draft-llm.ts')
  for (const text of [
    '(buyer.example)', '[buyer.co.uk]', '“buyer.example”.',
    "Seller's ideal customer profile: internal targeting",
    "The seller never sells to: internal targeting",
    'A note. About Example Seller: internal targeting',
    'Seller’s positioning: internal targeting',
    "Common objections and the seller's answers: internal targeting",
  ]) {
    const { body } = composeDraftCopy({ ...lead, evidence_excerpt: 'Blue Lake opened a second office.\n' + text }, seller, positioning)
    assert.doesNotMatch(body, /buyer\.|internal targeting/i, body)
    assert.equal(parseDraftOutput('Subject: Quick question\n\nHi Ji,\n\n' + text + '\n\nThanks,'), null)
  }
})
