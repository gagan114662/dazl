import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { searchMarketTasks } from '../lib/scan/search-market.ts'

test('#2257: the two-country benchmark keeps the original request in each market task', () => {
  const benchmark = JSON.parse(readFileSync(new URL('../../bench/prompts.json', import.meta.url), 'utf8')) as { cases: { id: string; query: string }[] }
  const query = benchmark.cases.find(entry => entry.id === 'latam-nearshoring-new-plant')!.query
  assert.deepEqual(searchMarketTasks(query), [
    { country: 'MX', original: query },
    { country: 'BR', original: query },
  ])
})
