import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { mirrorExecutablePath } from './helpers/fixture-path-mirror.mts'

test('ordered executable copies skip unusable entries without linking back', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'path-mirror-'))
  try {
    const a = path.join(root, 'a'), b = path.join(root, 'b'), out = path.join(root, 'out')
    mkdirSync(a); mkdirSync(b)
    const put = (dir: string, name: string, value: string, mode = 0o755) => {
      const p = path.join(dir, name); writeFileSync(p, value); chmodSync(p, mode)
    }
    put(a, 'tool', 'first'); put(b, 'tool', 'second')
    put(a, 'fallback', 'not executable', 0o644); put(b, 'fallback', 'usable')
    symlinkSync('tool', path.join(a, 'link'))
    symlinkSync('missing', path.join(a, 'broken')); put(b, 'broken', 'later')
    symlinkSync('loop', path.join(a, 'loop')); put(b, 'loop', 'later loop')
    mkdirSync(path.join(a, 'directory'))
    let validated: readonly string[] = []
    mirrorExecutablePath([path.join(root, 'absent'), a, b], out, sources => { validated = sources })
    assert.deepEqual([...validated].sort(), [path.join(a, 'link'), path.join(a, 'tool'), path.join(b, 'broken'), path.join(b, 'fallback'), path.join(b, 'loop')].map(p => realpathSync(p)).sort())
    const blocked = path.join(root, 'blocked')
    assert.throws(() => mirrorExecutablePath([a, b], blocked, () => { throw new Error('untrusted') }), /untrusted/)
    assert.equal(existsSync(blocked), false)
    assert.deepEqual(readdirSync(out).sort(), ['broken', 'fallback', 'link', 'loop', 'tool'])
    assert.equal(readFileSync(path.join(out, 'tool'), 'utf8'), 'first')
    assert.equal(readFileSync(path.join(out, 'fallback'), 'utf8'), 'usable')
    assert.equal(readFileSync(path.join(out, 'broken'), 'utf8'), 'later')
    assert.equal(readFileSync(path.join(out, 'loop'), 'utf8'), 'later loop')
    assert.equal(readFileSync(path.join(out, 'link'), 'utf8'), 'first')
    assert.ok(lstatSync(path.join(out, 'link')).isFile())
    assert.equal(lstatSync(path.join(out, 'link')).mode & 0o777, 0o755)
    put(a, 'tool', 'changed')
    assert.equal(readFileSync(path.join(out, 'link'), 'utf8'), 'first')
    assert.throws(() => mirrorExecutablePath([a], out, () => {}), /EEXIST/)
    assert.throws(() => mirrorExecutablePath([path.join(a, 'tool')], path.join(root, 'other'), () => {}), /ENOTDIR/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})
test('copies the validated target even if its selection symlink changes', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'path-pin-'))
  try {
    const bin = path.join(root, 'bin'); mkdirSync(bin)
    const good = path.join(root, 'good'), bad = path.join(root, 'bad'), link = path.join(bin, 'cmd')
    writeFileSync(good, 'good'); chmodSync(good, 0o755); writeFileSync(bad, 'bad'); chmodSync(bad, 0o755)
    symlinkSync(good, link)
    const out = path.join(root, 'out')
    mirrorExecutablePath([bin], out, sources => { assert.deepEqual(sources, [realpathSync(good)]); rmSync(link); symlinkSync(bad, link) })
    assert.equal(readFileSync(path.join(out, 'cmd'), 'utf8'), 'good')
  } finally { rmSync(root, { recursive: true, force: true }) }
})
