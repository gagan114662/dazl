import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { inCI, repoRoot, trustedReleaseRoot } from './helpers/trusted-release-root.mts'
import { mirrorExecutablePath } from './helpers/fixture-path-mirror.mts'
import { validateFixtureSources } from './helpers/fixture-trusted-sources.mts'

const hasAclTools = spawnSync('sh', ['-c', 'command -v getfacl && command -v setfacl'], { stdio: 'ignore' }).status === 0
test('mirror uses the real guard and rejects an ACL-bearing source', { skip: process.platform !== 'linux' || (!hasAclTools && !inCI) }, t => {
  assert.ok(hasAclTools, 'CI requires getfacl and setfacl for this control')
  const root = trustedReleaseRoot('mirror-guard-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = path.join(root, 'first')
  const second = path.join(root, 'second')
  mkdirSync(first); mkdirSync(second)
  symlinkSync('missing', path.join(first, 'tool'))
  const source = path.join(second, 'tool')
  writeFileSync(source, 'trusted\n'); chmodSync(source, 0o755)
  const guard = path.join(repoRoot, 'ops/backup/code-trust.sh')
  const validate = (sources: readonly string[]) => validateFixtureSources(guard, '/usr/sbin:/usr/bin:/sbin:/bin', sources)
  const out = path.join(root, 'out')
  mirrorExecutablePath([first, second], out, validate)
  assert.equal(readFileSync(path.join(out, 'tool'), 'utf8'), 'trusted\n')
  validate([path.join(out, 'tool')])
  const acl = spawnSync('setfacl', ['-m', 'u:12345:r--', source], { encoding: 'utf8' })
  assert.equal(acl.status, 0, acl.stderr)
  const rejected = path.join(root, 'rejected')
  assert.throws(() => mirrorExecutablePath([second], rejected, validate), /extended ACLs/)
  assert.equal(existsSync(rejected), false)
})
