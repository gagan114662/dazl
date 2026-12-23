import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchMarketTasks } from '../lib/scan/search-market.ts'

test('#2257: each market task keeps the original multi-country request', () => {
  const benchmark = JSON.parse(readFileSync(new URL('../../bench/prompts.json', import.meta.url), 'utf8')) as { cases: { id: string; query: string }[] }
  const query = benchmark.cases.find(entry => entry.id === 'latam-nearshoring-new-plant')!.query
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'MX', original: query, places: [] },
    { country: 'BR', original: query, places: [] },
  ])
})

test('#2257: an excluded country does not become a task and its wording is retained', () => {
  const query = 'Companies in France and Germany excluding Canada'
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'FR', original: query, places: [] },
    { country: 'DE', original: query, places: [] },
  ])
})

test('#2257: a separately excluded named market is removed from the tasks', () => {
  const query = 'Companies in France and Germany excluding France'
  assert.deepEqual(searchMarketTasks(query), [{ country: 'DE', original: query, places: [] }])
})

test('#2257: German market names produce separate tasks with their original wording', () => {
  const query = 'Firmen in Deutschland und Österreich'
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'DE', original: query, places: [] },
    { country: 'AT', original: query, places: [] },
  ])
})

test('#2257: a city the request names in each country is kept as that market\'s place, never a fragment of a country\'s name', () => {
  const query = 'Manufacturers in Mexico City, Mexico and São Paulo, Brazil'
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'MX', original: query, places: ['Mexico City'] },
    { country: 'BR', original: query, places: ['São Paulo'] },
  ])
  const korea = 'Manufacturers in Japan and South Korea excluding China'
  assert.deepEqual(searchMarketTasks(korea), [{ country: 'JP', original: korea, places: [] }, { country: 'KR', original: korea, places: [] }])
})

test('#2257: more than four named markets does not produce a partial task plan', () => {
  const query = 'Manufacturers in France, Germany, Spain, Italy and Portugal'
  assert.equal(searchMarketTasks(query), null)
})
