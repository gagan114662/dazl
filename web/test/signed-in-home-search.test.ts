import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { APP_SEARCH_HREF, searchFormHref, signInLanding } from '../lib/search-entry.ts'

test('every signed-in new-search entry stays in the app regardless of the marketing-site flag', () => {
  assert.equal(APP_SEARCH_HREF, '/app#new-search')
  for (const homeForm of [false, true]) {
    assert.equal(searchFormHref(homeForm), '/app#new-search')
    for (const fromHome of [false, true]) for (const hasSearches of [false, true]) {
      assert.equal(signInLanding({ homeForm, fromHome, hasSearches }), '/app')
    }
  }
})
test('signed-in Home mounts the same authenticated composer, not just another link', () => {
  const page = readFileSync(new URL('../app/app/page.tsx', import.meta.url), 'utf8')
  assert.match(page, /<HomeSearch\s*\/>/)
})
test('legacy search URLs redirect to the signed-in composer instead of a missing page', async () => {
  const { default: config } = await import('../next.config.ts')
  const rules = await config.redirects!()
  for (const source of ['/app/search', '/app/plays/new']) {
    assert.ok(rules.some(rule => rule.source === source && rule.destination === '/app#new-search'))
  }
})
