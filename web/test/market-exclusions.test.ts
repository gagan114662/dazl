import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveSearchMarket, tinyfishMarket } from '../lib/scan/search-market.ts'

test('a trailing exclusion is never the destination of an edited search', () => {
  for (const [query, expected] of [
    ['Clinics in France excluding Canada', 'FR'],
    ['Cliniques en France sauf Canada', 'FR'],
    ['Empresas en España excepto Canadá', 'ES'],
    ['Firmen in Deutschland außer Canada', 'DE'],
    ['Companies in Portugal, not Canada', 'PT'],
    ['Hospitals in Germany except Canada', 'DE'],
  ]) {
    const market = resolveSearchMarket(query, { country: 'CA', language: 'en' })
    assert.deepEqual(tinyfishMarket(market), { location: expected }, query)
  }
})

test('excluded account and profile countries cannot leak in through locale fallback', () => {
  const ca = { country: 'CA', language: 'fr' }
  for (const query of ['Clinics excluding Canada', 'Cliniques sauf Canada', 'Clinics. Skip: firms in Canada']) {
    assert.deepEqual(tinyfishMarket(resolveSearchMarket(query, ca, ca)), {}, query)
    assert.equal(resolveSearchMarket(query, ca, { country: 'PT' }).country, 'PT', query)
  }
  assert.equal(resolveSearchMarket('Companies in France and Germany excluding Canada', ca).country, null)
  assert.equal(resolveSearchMarket('Not for profit clinics in France').country, 'FR')
  assert.equal(resolveSearchMarket('Companies not in Canada', ca).country, null)
  assert.equal(resolveSearchMarket('Companies not only in Canada').country, 'CA')
  assert.equal(resolveSearchMarket('Companies in Canada excluding franchises', ca).country, 'CA')
})
