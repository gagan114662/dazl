import { PRICE_DISCLOSURE } from '../lib/plans.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PRIVACY, TERMS } from '../lib/legal/policy.ts'

test('the published policies agree with the disabled key form and keep earlier provider billing distinct from Pro', () => {
  const route = readFileSync(new URL('../app/api/settings/llm-key/route.ts', import.meta.url), 'utf8')
  const save = route.slice(route.indexOf('export async function PUT'), route.indexOf('export async function DELETE'))
  assert.match(save, /Saving AI keys is no longer supported[\s\S]*status: 410/)
  assert.doesNotMatch(save, /saveKey\s*\(/)
  for (const sections of [PRIVACY, TERMS]) {
    const copy = sections.flatMap(section => [section.heading, ...section.paragraphs]).join(' ')
    assert.doesNotMatch(copy, /\bYour key\b|\byour (?:own )?(?:AI|Anthropic) key\b|on your own key|everything else runs on|key you saved/i)
    assert.match(copy, /dazl no longer accepts new AI credentials/)
    assert.match(copy, /previously connected/i)
  }
  const terms = TERMS.flatMap(section => section.paragraphs).join(' ')
  assert.match(terms, /Anthropic bills you directly/)
  assert.match(terms, /Pro is optional/)
  assert.match(terms, /US\$49 per month/)
})

test('Pricing and Settings explain the same limits without offering new keys', () => {
  const disclosure = PRICE_DISCLOSURE
  // Both pages render the one disclosure for the deployment as configured (lib/plans.ts priceDisclosure); Settings is a
  // client component, so its server page hands it the string and it falls back to the published text.
  const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
  assert.match(read('app/pricing/page.tsx'), /\{priceDisclosure\(\)\}/)
  assert.match(read('app/app/settings/plan-panel.tsx'), /disclosure = PRICE_DISCLOSURE/)
  // both pages that mount the panel tell it how many searches Pro includes, so its no-provider warning never contradicts the disclosure
  for (const page of ['app/app/settings/page.tsx', 'app/app/billing/paid-plan.tsx']) assert.match(read(page), /<PlanPanel [^\n]*includedSearches=\{proAllowance\(\)\?\.searchesPerMonth \?\? 0\}/, page)
  assert.match(read('app/app/settings/plan-panel.tsx'), /<p>\{disclosure\}<\/p>/)
  for (const file of ['app/app/settings/page.tsx', 'app/app/billing/paid-plan.tsx']) assert.match(read(file), /disclosure=\{priceDisclosure\(\)\}/)
  assert.match(disclosure, /no extra searches/i)
  assert.match(disclosure, /previously connected/i)
  assert.match(disclosure, /provider bills.*separately/i)
  assert.match(disclosure, /cannot add a new key/i)
  assert.doesNotMatch(disclosure, /your own (?:AI |provider )?key/i)
})
