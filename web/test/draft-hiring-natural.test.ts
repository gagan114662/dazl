import test from 'node:test'
import assert from 'node:assert/strict'
import { composeDraftCopy } from '../lib/outreach/draft-copy.ts'

const offer = 'Scheduling software for growing teams'
const base = { name: 'Jessica Gray', company: 'Buchanan Barry LLP', confidence: 85, signal: 'Hiring a Staff Accountant / Senior Staff Accountant in Calgary (posted Nov 23, 2026); also lists Tax Accountant and Accounting Manager openings', signal_kind: null, evidence_excerpt: 'Staff Accountant/ Senior Staff Accountant', event_date: '2026-11-23', event_date_proof: 'page_bound' }

test('#1710 observed title-only hiring signal becomes a natural sentence, not a pasted dated fragment', () => {
  const { body } = composeDraftCopy(base, 'Example Seller', offer)
  assert.match(body, /^Hi Jessica,\n\nI saw your job posting for Staff Accountant\/ Senior Staff Accountant, dated November 23, 2026\./)
  assert.doesNotMatch(body, /I saw that on|\("Staff|\bwe scheduling/i)
})

test('a role and company sharing their first word never turns a title into a factual clause', () => {
  const { body } = composeDraftCopy({ ...base, company: 'Staff Partners', evidence_excerpt: 'Staff Accountant' }, 'Example Seller', offer)
  assert.match(body, /I saw your job posting for Staff Accountant, dated November 23, 2026\./)
  assert.doesNotMatch(body, /I saw that on/)
})

test('a title with no saved company still forms a complete sentence', () => {
  const { body } = composeDraftCopy({ ...base, company: null, evidence_excerpt: 'Senior Staff Accountant' }, 'Example Seller', offer)
  assert.match(body, /I saw your job posting for Senior Staff Accountant, dated November 23, 2026\./)
})

test('unverified dates are omitted, and mixed-case acronym role names survive', () => {
  const { body } = composeDraftCopy({ ...base, evidence_excerpt: 'Senior SDR / AE', event_date_proof: null }, 'Example Seller', offer)
  assert.match(body, /I saw your job posting for Senior SDR \/ AE\./)
  assert.doesNotMatch(body, /November 23|dated/)
})

test('a non-title recruiting sentence is not forced into a role slot', () => {
  const { body } = composeDraftCopy({ ...base, evidence_excerpt: 'Join our team and help us grow.' }, 'Example Seller', offer)
  assert.match(body, /I saw your job posting, dated November 23, 2026\./)
  assert.doesNotMatch(body, /posting for Join|that on.*Join|\("Join/)
})

test('unverified or human-only evidence never becomes a hiring assertion', () => {
  for (const fields of [{ confidence: null }, { confidence: null, human_confirmed_at: 1 }, { review_reason: 'quote_unconfirmed' }]) {
    const { body } = composeDraftCopy({ ...base, ...fields }, 'Example Seller', offer)
    assert.doesNotMatch(body, /job posting|hiring|Staff Accountant|November 23/)
    assert.match(body, /I came across Buchanan Barry LLP/)
  }
})

test('complete company hiring statements and non-hiring factual statements retain their source facts', () => {
  assert.match(composeDraftCopy({ ...base, evidence_excerpt: 'Buchanan Barry LLP is hiring a Senior Staff Accountant' }, 'Example Seller', offer).body, /Buchanan Barry LLP is hiring a Senior Staff Accountant/)
  assert.match(composeDraftCopy({ ...base, signal: 'Raised a Series A', signal_kind: 'funding', evidence_excerpt: 'Buchanan Barry LLP raised $12 million' }, 'Example Seller', offer).body, /Buchanan Barry LLP raised \$12 million/)
})
