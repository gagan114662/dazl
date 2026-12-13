import test from 'node:test'
import assert from 'node:assert/strict'
import { zeroResultReason, type ZeroResultInput, type ZeroResultReason } from '../lib/zero-result-reason.ts'

const validCodes = ['non_saas_offer', 'signal_too_narrow', 'budget_spent', 'unknown'] as const
const base: ZeroResultInput = {
  stop: null, query: 'find software for appointment scheduling', searchesUsed: 1,
  searchAllowance: 5, candidates: 0, rejected: 0,
}
const result = (overrides: Partial<ZeroResultInput> = {}): ZeroResultReason => zeroResultReason({ ...base, ...overrides })

// Lane PLACES (order J): dazl searches any country, so no result is ever explained by where the buyers are. The old "dazl covers the US and
// Canada for now" answer is gone; a stop that still carries the retired word gets the plain generic answer, never a region limit.
test('no region limit: a retired region stop reads as the generic answer and no copy names a country', () => {
  for (const stop of ['unsupported_region', 'out_of_region', 'outside_supported_region']) assert.deepEqual(result({ stop }), {
    code: 'unknown',
    reason: "We couldn't find leads for this search.",
    nextStep: 'Try rewording it with a clear buyer and signal.',
  }, stop)
})
test('no answer names a city, a region, a country or a trade as its example', () => {
  const all: ZeroResultInput[] = [base, { ...base, stop: 'unsupported_region' }, { ...base, stop: 'search_limit_reached' }, { ...base, stop: 'budget_spent' }, { ...base, candidates: 1, rejected: 1 },
    { ...base, offer: 'I need a poem for personal use, not a business.' }, { ...base, stop: 'provider_rate_limited' }, { ...base, searchesUsed: 5 }]
  for (const input of all) {
    const got = zeroResultReason(input)
    assert.doesNotMatch(`${got.reason} ${got.nextStep}`, /\b(?:US|USA|Canada|United States|Ohio|Toronto|Ontario|dentists?)\b/, JSON.stringify(got))
  }
})
test('non-commercial offer copy and action', () => {
  assert.deepEqual(result({ offer: 'I need a poem for personal use, not a business.' }), {
    code: 'non_saas_offer',
    reason: "We couldn't find companies showing that signal for this kind of offer.",
    nextStep: 'Name the buyer, where they are, and a clear sign they need you, like opening a second office.',
    action: { label: 'Edit search', href: '/app/leads' },
  })
})
test('narrow signal interpolates the candidate count', () => {
  const got = result({ candidates: 7, rejected: 7 })
  assert.equal(got.code, 'signal_too_narrow')
  assert.equal(got.reason, 'We found 7 companies, but none passed the checks.')
  assert.equal(got.nextStep, 'Try a wider area or drop one requirement.')
})
test('both exhausted allowance branches use the actual searches used', () => {
  assert.equal(result({ searchesUsed: 5, searchAllowance: 5 }).code, 'budget_spent')
  assert.match(result({ searchesUsed: 5, searchAllowance: 5 }).reason, /used all 5 of its web searches/)
  assert.equal(result({ searchesUsed: 3, searchAllowance: 3 }).code, 'budget_spent')
  assert.match(result({ searchesUsed: 3, searchAllowance: 3 }).reason, /used all 3 of its web searches/)
  assert.equal(result({ searchesUsed: 5, searchAllowance: 5 }).nextStep, 'Try a narrower request, like one city or one signal, and run it again.')
})
test('provider rate limiting with remaining allowance is unknown, not budget spent', () => {
  const got = result({ stop: 'provider_rate_limited', searchesUsed: 2, searchAllowance: 5 })
  assert.equal(got.code, 'unknown')
  assert.equal(got.reason, 'The search service is busy.')
  assert.equal(got.nextStep, 'Try again in a few minutes.')
})
test('both generic unknown branches use approved copy', () => {
  const expected = {
    code: 'unknown',
    reason: "We couldn't find leads for this search.",
    nextStep: 'Try rewording it with a clear buyer and signal.',
  }
  assert.deepEqual(result(), expected)
  assert.deepEqual(result({ stop: 'provider_failed', candidates: 0 }), expected)
})
test('always returns an object with one allowed code and no raw internal code in reason', () => {
  const inputs: ZeroResultInput[] = [base, { ...base, stop: 'unsupported_region' }, { ...base, stop: 'search_limit_reached' }, { ...base, candidates: 1, rejected: 1 }, { ...base, offer: 'I need a poem for personal use, not a business.' }, { ...base, stop: 'provider_rate_limited', searchesUsed: 2, searchAllowance: 5 }]
  for (const input of inputs) {
    const got = zeroResultReason(input)
    assert.ok(got && typeof got === 'object')
    assert.ok(validCodes.includes(got.code))
    assert.doesNotMatch(got.reason, /unsupported_region|non_saas_offer|signal_too_narrow|budget_spent|unknown|provider_rate_limited/)
  }
})
