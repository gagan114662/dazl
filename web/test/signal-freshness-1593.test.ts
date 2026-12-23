import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { signalIdentity } from '../lib/discover/signal-identity.ts'
import { classifySignalFreshness } from '../lib/discover/signal-freshness.ts'

const source = JSON.parse(readFileSync(new URL('./fixtures/349-revnu-source.json', import.meta.url), 'utf8')) as { url: string }
const signal = { person: 'George Jefferson', sourceUrl: source.url, eventDate: '2026-10-01' }

test('#1593 a repeat only marks a dated, unseen person and source as new after the last run', () => {
  const key = signalIdentity(signal.person, signal.sourceUrl)!
  assert.equal(classifySignalFreshness(signal, new Set(), '2026-09-30', '2026-12-22'), 'new')
  assert.equal(classifySignalFreshness(signal, new Set([key]), '2026-09-30', '2026-12-22'), 'seen')
  assert.equal(classifySignalFreshness(signal, new Set(), '2026-10-02', '2026-12-22'), 'before')
  assert.equal(classifySignalFreshness(signal, new Set(), '2026-10-01', '2026-12-22'), 'unknown')
  assert.equal(classifySignalFreshness(signal, new Set(), '2026-09-29', '2026-09-30'), 'unknown')
  assert.equal(classifySignalFreshness({ ...signal, eventDate: null }, new Set(), '2026-09-30', '2026-12-22'), 'unknown')
})
