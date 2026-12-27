import assert from 'node:assert/strict'
import test from 'node:test'
import { typedFirstSearch } from '../app/app/welcome/typed-first-search.ts'

// #2552 and the approved typed plan: only the words the user explicitly supplied become seller and audience.
test('#2552 reviews an explicit audience without importing it into what the seller offers', () => {
  const result = typedFirstSearch('We sell appointment scheduling software and want to find dental clinics in Oakville')
  assert.ok(result && 'read' in result)
  assert.equal(result.read.sells, 'We sell appointment scheduling software')
  assert.equal(result.query, 'dental clinics in Oakville')
  assert.deepEqual([result.read.where, result.read.signals, result.read.exclude], [[], [], []])
})

test('#2552 leaves seller descriptions and websites on the suggestion path', () => {
  assert.equal(typedFirstSearch('I run a bookkeeping firm in Toronto'), null)
  assert.equal(typedFirstSearch('I help teams write and find grants'), null)
  assert.equal(typedFirstSearch('Reach new patients with online booking'), null)
  assert.equal(typedFirstSearch('Reach field crews through secure dispatch alerts'), null)
  assert.equal(typedFirstSearch('studio.example'), null)
})

test('#2552 sends benefit-led descriptions of the seller’s own offering to suggestions', () => {
  for (const description of [
    'Find the right hire faster with our ATS',
    'Look for wasted spend using my bookkeeping dashboard',
    'Find delivery bottlenecks through our route-planning reports',
  ]) assert.equal(typedFirstSearch(description), null, description)
})

test('#2552 does not count search sources as the seller’s offer', () => {
  for (const request of [
    'Find dental clinics using our internal prospect list as your only source',
    'Look for independent bookstores through our partner directory as the primary source',
    'Find payroll firms only using our contact export',
    'From our member directory, find translation firms.',
    'Find translation firms from our member directory.',
    'Using our member directory, find translation firms.',
    'Find translation firms, using our member directory.',
    'Using our member directory as a source, find translation firms',
    'Reach purchasing managers using our vendor register as a source',
  ]) {
    const result = typedFirstSearch(request)
    assert.ok(result && 'error' in result, request)
    assert.match(result.error, /what you sell/, request)
  }
})

test('#2552 requires a stated offer rather than treating an introductory fragment as one', () => {
  const request = typedFirstSearch('We use a membership directory; find translation firms')
  assert.ok(request && 'error' in request)
  assert.match(request.error, /what you sell/)
})

test('#2552 leaves a lookup source on the audience side of a clearly stated offer', () => {
  const sells = 'Our company provides localization software'
  const query = 'translation firms from our member directory'
  const result = typedFirstSearch(`${sells}; find ${query}`)
  assert.ok(result && 'read' in result)
  assert.equal(result.read.sells, sells)
  assert.equal(result.query, query)

  const mixed = typedFirstSearch(`${sells}; from our member directory, find translation firms`)
  assert.ok(mixed && 'error' in mixed)
  assert.match(mixed.error, /after who you want to find/)
})

test('#2552 does not count a statement about running or supplying the lookup as an offer', () => {
  for (const request of [
    'We run this search using our member directory; find translation firms.',
    'Our team provides the vendor lookup using our supplier records; find industrial distributors.',
    'I provide our client export for this lead search; find independent retailers.',
    'We run our member directory to identify translators; find local agencies.',
  ]) {
    const result = typedFirstSearch(request)
    assert.ok(result && 'error' in result, request)
    assert.match(result.error, /what you sell/, request)
  }
})

test('#2552 distinguishes a stated business or product from a lookup operation', () => {
  for (const [sells, query] of [
    ['We build inventory forecasting software', 'specialty food wholesalers'],
    ['We run a payroll consultancy', 'independent home-care agencies'],
    ['Our company builds site search software', 'independent publishers'],
  ]) {
    const result = typedFirstSearch(`${sells}; find ${query}`)
    assert.ok(result && 'read' in result, sells)
    assert.equal(result.read.sells, sells)
    assert.equal(result.query, query)
  }
})

test('#2552 asks for one audience rather than choosing between competing instructions', () => {
  const ambiguous = typedFirstSearch('We sell appointment scheduling software; find dental clinics in Oakville and look for dental suppliers in Burlington')
  assert.ok(ambiguous && 'error' in ambiguous)
  assert.match(ambiguous.error, /one audience/)
})

test('#2552 asks what the seller offers before reviewing a buyer-only request', () => {
  for (const request of [
    'Find dental clinics in Oakville',
    'Look for independent pharmacies',
    'Find dental clinics with online booking',
    'Look for employers using an ATS',
    'Find our customers with overdue invoices',
    'Find companies using our billing software; find their finance teams',
    'I want to find dental clinics in Oakville',
    'Can you find clinics using our scheduling software?',
    'Could you please reach operations managers at independent pharmacies?',
  ]) {
    const buyerOnly = typedFirstSearch(request)
    assert.ok(buyerOnly && 'error' in buyerOnly)
    assert.match(buyerOnly.error, /what you sell/)
  }
})
