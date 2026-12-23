import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { watchSignalFreshness, watchSignalKey } from '../lib/discover/watch-signal.ts'

const source = JSON.parse(readFileSync(new URL('./fixtures/349-revnu-source.json', import.meta.url), 'utf8')) as { url: string }
const signal = { name: 'George Jefferson', source_url: source.url, event_date: '2026-10-01', event_date_proof: 'page_bound' }
const second = (day: string) => Date.parse(`${day}T12:00:00Z`) / 1000

test('#1593 identifies a previously seen signal and only alerts a later dated one', () => {
  const key = watchSignalKey(signal)!
  assert.equal(watchSignalFreshness(signal, new Set(), second('2026-09-30'), second('2026-10-02')), true)
  assert.equal(watchSignalFreshness(signal, new Set([key]), second('2026-09-30'), second('2026-10-02')), false)
  assert.equal(watchSignalFreshness(signal, new Set(), second('2026-10-02'), second('2026-10-03')), false)
  assert.equal(watchSignalFreshness(signal, new Set(), second('2026-10-01'), second('2026-10-02')), false)
  assert.equal(watchSignalFreshness(signal, new Set(), null, second('2026-10-02')), true)
  assert.equal(watchSignalFreshness(signal, new Set(), null, second('2026-09-30')), false)
  assert.equal(watchSignalFreshness({ ...signal, event_date_proof: null }, new Set(), second('2026-09-30'), second('2026-10-02')), null)
  assert.equal(watchSignalFreshness({ ...signal, name: 'CEO' }, new Set(), second('2026-09-30'), second('2026-10-02')), null)
})
