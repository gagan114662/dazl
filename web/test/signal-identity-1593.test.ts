import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { signalIdentity } from '../lib/discover/signal-identity.ts'

const source = JSON.parse(readFileSync(new URL('./fixtures/349-revnu-source.json', import.meta.url), 'utf8')) as { url: string }

test('#1593 identifies a repeated signal by the person and source, not the company alone', () => {
  const george = signalIdentity('George Jefferson', source.url)
  const art = signalIdentity('Art Freebrey', source.url)
  assert.ok(george)
  assert.equal(signalIdentity('  GEORGE  JEFFERSON ', source.url + '#article'), george)
  assert.notEqual(art, george)
  assert.notEqual(signalIdentity('George Jefferson', 'https://revnu.com/blog/we-raised-3m-to-build-the-future-of-growth'), george)
  assert.equal(signalIdentity('', source.url), null)
  assert.equal(signalIdentity('George Jefferson', ''), null)
  assert.equal(signalIdentity('George Jefferson', 'not a URL'), null)
})
