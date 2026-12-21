import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { jobPath, repoRoot, trustedReleaseRoot } from './helpers/trusted-release-root.mts'
import { validateFixtureSources } from './helpers/fixture-trusted-sources.mts'

test('Node copy fails closed on unavailable guard and unsafe sources', () => {
  const root = trustedReleaseRoot('node-copy-guard-')
  try {
    const guard = path.join(repoRoot, 'ops/backup/code-trust.sh')
    assert.throws(() => validateFixtureSources(guard, path.join(root, 'missing'), [process.execPath]), /fixture source trust failed/)
    if (process.platform === 'linux') {
      const source = path.join(root, 'unsafe-node')
      copyFileSync(process.execPath, source)
      chmodSync(source, 0o777)
      const target = path.join(root, 'source-target')
      mkdirSync(target)
      const code = [
        `import { jobPath } from ${JSON.stringify(new URL('./helpers/trusted-release-root.mts', import.meta.url).href)}`,
        `try { jobPath(process.argv[1], () => {}); throw new Error('unsafe source accepted') }`,
        `catch (error) { if (!String(error).includes('anyone can write') || !String(error).includes(process.execPath)) throw error }`,
      ].join('\n')
      const child = spawnSync(source, ['--experimental-strip-types', '--input-type=module', '-e', code, target], { encoding: 'utf8', timeout: 30000 })
      assert.equal(child.status, 0, `${child.error ?? ''} ${child.stderr}`)
      assert.equal(existsSync(path.join(target, 'node-bin', 'node')), false)
      const existing = path.join(root, 'existing')
      const bin = path.join(existing, 'node-bin')
      mkdirSync(bin, { recursive: true })
      const node = path.join(bin, 'node')
      writeFileSync(node, 'untrusted\n')
      chmodSync(node, 0o777)
      assert.throws(() => jobPath(existing, () => {}), error => error instanceof Error && error.message.includes('anyone can write') && error.message.includes(node))
      assert.equal(readFileSync(node, 'utf8'), 'untrusted\n')
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
