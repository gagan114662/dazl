import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { mirrorExecutablePath } from './helpers/fixture-path-mirror.mts'
import { FixtureSourceRejected, selectTrustedFixtureSources } from './helpers/fixture-trusted-sources.mts'

test('omits rejected first entries without falling back, while copying validated tools', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'fixture-selection-'))
  try {
    const first = path.join(root, 'first'), second = path.join(root, 'second')
    mkdirSync(first); mkdirSync(second)
    const bad = path.join(first, 'tool'), good = path.join(first, 'good')
    writeFileSync(bad, 'unsafe'); chmodSync(bad, 0o755)
    writeFileSync(good, 'trusted'); chmodSync(good, 0o755)
    writeFileSync(path.join(second, 'tool'), 'later'); chmodSync(path.join(second, 'tool'), 0o755)
    const validate = (sources: readonly string[]) => {
      if (sources.includes(realpathSync(bad))) throw new FixtureSourceRejected('unsafe')
    }
    const out = path.join(root, 'out')
    mirrorExecutablePath([first, second], out, validate, sources => selectTrustedFixtureSources(sources, validate))
    assert.equal(readFileSync(path.join(out, 'good'), 'utf8'), 'trusted')
    assert.equal(existsSync(path.join(out, 'tool')), false)
    const unknown = path.join(root, 'unknown')
    assert.throws(() => mirrorExecutablePath([first], unknown, () => {}, () => ['/unknown']), /unknown source/)
    assert.equal(existsSync(unknown), false)
    let calls = 0
    const unstable = () => { if (++calls > 1) throw new FixtureSourceRejected('changed') }
    const stale = path.join(root, 'stale')
    assert.throws(() => mirrorExecutablePath([first], stale, unstable, sources => selectTrustedFixtureSources(sources, unstable)), /changed/)
    assert.equal(calls, 2)
    assert.equal(existsSync(stale), false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('all rejected and non-rejection errors remain fatal', () => {
  assert.throws(() => selectTrustedFixtureSources(['a', 'b'], () => { throw new FixtureSourceRejected('rejected') }), /rejected/)
  assert.throws(() => selectTrustedFixtureSources(['a', 'b'], () => { throw new Error('validator unavailable') }), /validator unavailable/)
})
