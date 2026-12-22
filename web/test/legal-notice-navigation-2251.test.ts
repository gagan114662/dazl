import test from 'node:test'
import assert from 'node:assert/strict'
import { isPeopleNavigationPath, isPeoplePageExact } from '../lib/search/people-pages.ts'
import { buyerNavigationLinks } from '../lib/scan/fetch-page.ts'

test('#2251 buyer research recognizes a published French legal-notice link without widening employer attribution', () => {
  // The paths come from the public navigation of facchini-avocat.com and trugnan-avocats.com.
  assert.equal(isPeopleNavigationPath('/mentions-legales/'), true)
  assert.equal(isPeopleNavigationPath('/mentions-legales'), true)
  assert.equal(isPeopleNavigationPath('/mentions-legales/article'), false)
  assert.equal(isPeoplePageExact('https://www.facchini-avocat.com/mentions-legales/'), false)
})

test('#2251 buyer research keeps a legal-notice link from a real company homepage', () => {
  const html = '<a href="/mentions-legales">Mentions légales</a>'
  assert.deepEqual(buyerNavigationLinks(html, 'https://www.trugnan-avocats.com/'), [
    'https://www.trugnan-avocats.com/mentions-legales',
  ])
})
