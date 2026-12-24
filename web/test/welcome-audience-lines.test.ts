// #2491: two suggested audiences are not run into one sentence.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('suggested audiences are separated, not joined with and', () => {
  const source = readFileSync(new URL('../lib/welcome.ts', import.meta.url), 'utf8')
  assert.match(source, /buyers: \(buyer\.who\.length \? buyer\.who : buyer\.industries\)\.join\(' · '\)/)
})
