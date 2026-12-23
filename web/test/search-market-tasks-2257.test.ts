import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { marketSearchAllocations, marketTaskInstructions, searchMarketTasks } from '../lib/scan/search-market.ts'

test('#2257: each market task keeps the original multi-country request', () => {
  const benchmark = JSON.parse(readFileSync(new URL('../../bench/prompts.json', import.meta.url), 'utf8')) as { cases: { id: string; query: string }[] }
  const query = benchmark.cases.find(entry => entry.id === 'latam-nearshoring-new-plant')!.query
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'MX', original: query },
    { country: 'BR', original: query },
  ])
})

test('#2257: each market gets a bounded share of the same search allowance', () => {
  const benchmark = JSON.parse(readFileSync(new URL('../../bench/prompts.json', import.meta.url), 'utf8')) as { cases: { id: string; query: string }[] }
  const query = benchmark.cases.find(entry => entry.id === 'latam-nearshoring-new-plant')!.query
  assert.deepEqual(marketSearchAllocations(query, 5), [
    { country: 'MX', original: query, maxSearches: 3 },
    { country: 'BR', original: query, maxSearches: 2 },
  ])
  assert.equal(marketSearchAllocations(query, 1), null)
})

test('#2257: an excluded country does not become a task and its wording is retained', () => {
  const query = 'Companies in France and Germany excluding Canada'
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'FR', original: query },
    { country: 'DE', original: query },
  ])
})

test('#2257: a separately excluded named market is removed from the tasks', () => {
  const query = 'Companies in France and Germany excluding France'
  assert.deepEqual(searchMarketTasks(query), [{ country: 'DE', original: query }])
})

test('#2257: German market names produce separate tasks with their original wording', () => {
  const query = 'Firmen in Deutschland und Österreich'
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'DE', original: query },
    { country: 'AT', original: query },
  ])
})

test('#2257: more than four named markets does not produce a partial task plan', () => {
  const query = 'Manufacturers in France, Germany, Spain, Italy and Portugal'
  assert.equal(searchMarketTasks(query), null)
})

test('#2257: market instructions ask for original wording and exclusions beside translations', () => {
  const query = 'Companies in France and Germany excluding Canada'
  const instructions = marketTaskInstructions(query)
  assert.ok(instructions)
  assert.match(instructions, /keep the original request beside any translation/i)
  assert.match(instructions, /every other requirement and exclusion/i)
  assert.deepEqual(JSON.parse(instructions.slice(instructions.indexOf('Tasks: ') + 'Tasks: '.length)), [
    { country: 'FR', original: query },
    { country: 'DE', original: query },
  ])
})
