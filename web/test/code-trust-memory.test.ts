// "Make GitHub's checks fast, even and trustworthy": ops/backup/code-trust.sh remembers each folder it already passed in one
// call, so the many roots of one release share the check of the folders above them, and it refuses everything it refused
// before. The real code_trust on real folders under the trusted root (helpers/trusted-release-root.mts); GNU find and
// stat are needed, as on the box and in CI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { aclStandIn, realGetfacl, repoRoot, trustedReleaseRoot } from './helpers/trusted-release-root.mts'

const guard = path.join(repoRoot, 'ops/backup/code-trust.sh')
const gnu = spawnSync('find', ['/', '-maxdepth', '0', '-printf', '%u']).status === 0 && spawnSync('stat', ['-c', '%U', '/']).status === 0

// A getfacl that logs each call's paths, then runs the real one (or reports no ACLs where there is none, off CI).
function countingGetfacl(dir: string, note: (s: string) => void) {
  const standIn = aclStandIn(dir, note), bin = path.join(dir, 'counting-bin'), log = path.join(dir, 'getfacl.log')
  mkdirSync(bin, { recursive: true })
  const real = realGetfacl ? spawnSync('sh', ['-c', 'command -v getfacl'], { encoding: 'utf8' }).stdout.trim() : ''
  writeFileSync(path.join(bin, 'getfacl'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n${real ? `exec '${real}' "$@"` : 'exit 0'}\n`)
  chmodSync(path.join(bin, 'getfacl'), 0o755)
  return { PATH: `${bin}:${standIn}/usr/sbin:/usr/bin:/sbin:/bin`, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
}
// Without GNU find and stat nothing can be inspected: the guard must then refuse everything, which is all these tests check there.
function failsClosed(PATH: string, R: string) {
  const dir = path.join(R, 'x'); mkdirSync(dir)
  const r = trust(PATH, 'code_trust "$(id -un)" "$@"', dir)
  assert.equal(r.code, 1, r.out)
}
const trust = (PATH: string, script: string, ...roots: string[]) => {
  const r = spawnSync('bash', ['-c', `. "$1"; shift; ${script}`, 'trust', guard, ...roots], { encoding: 'utf8', env: { PATH, HOME: process.env.HOME ?? '' } as unknown as NodeJS.ProcessEnv, timeout: 120_000 })
  return { code: r.status, out: (r.stdout + r.stderr).trim() }
}

test('code_trust checks the folders above many roots once, not once per root', t => {
  const R = trustedReleaseRoot('code-trust-memory-'); t.after(() => rmSync(R, { recursive: true, force: true }))
  const { PATH, calls } = countingGetfacl(R, s => t.diagnostic(s))
  if (!gnu) return failsClosed(PATH, R)
  const dir = path.join(R, 'a/b/c'); mkdirSync(dir, { recursive: true })
  const files = Array.from({ length: 20 }, (_, i) => { const f = path.join(dir, `tool-${i}`); writeFileSync(f, '#!/bin/sh\n'); chmodSync(f, 0o755); return f })
  const r = trust(PATH, 'code_trust "$(id -un)" "$@"', ...files)
  assert.equal(r.code, 0, r.out)
  const asked = (p: string) => calls().filter(c => c.split(' ').includes(p)).length
  for (const folder of [dir, path.dirname(dir), path.join(R, 'a'), R, '/']) assert.equal(asked(folder), 1, `${folder} was asked about ${asked(folder)} times`)
  for (const f of files) assert.equal(asked(f), 1, `${f} itself is still checked`)
})

test('a remembered folder never lets through what the guard refused before', t => {
  const R = trustedReleaseRoot('code-trust-memory-'); t.after(() => rmSync(R, { recursive: true, force: true }))
  const { PATH } = countingGetfacl(R, s => t.diagnostic(s))
  if (!gnu) return failsClosed(PATH, R)
  const good = path.join(R, 'good'), open = path.join(R, 'open'), sub = path.join(good, 'sub')
  for (const d of [good, open, sub]) mkdirSync(d)
  writeFileSync(path.join(good, 'x'), ''); writeFileSync(path.join(open, 'y'), '')
  chmodSync(open, 0o1777)   // sticky and writable by anyone, like /tmp: refused even though sticky
  const me = '"$(id -un)"'
  // both orders: the folder that passed first must not vouch for the one that did not
  for (const roots of [[path.join(good, 'x'), path.join(open, 'y')], [path.join(open, 'y'), path.join(good, 'x')]]) {
    const r = trust(PATH, `code_trust ${me} "$@"`, ...roots)
    assert.equal(r.code, 1, r.out); assert.match(r.out, /^anyone can write \S*\/open$/m)
  }
  // a link through a folder anyone can write, to a folder that is fine
  const through = path.join(open, 'current'); symlinkSync(sub, through, 'dir')
  let r = trust(PATH, `code_trust ${me} "$@"`, good, through); assert.equal(r.code, 1, r.out); assert.match(r.out, /anyone can write \S*\/open$/m)
  // a file anyone can write, in a folder already passed
  chmodSync(path.join(good, 'x'), 0o666)
  r = trust(PATH, `code_trust ${me} "$@"`, sub, path.join(good, 'x')); assert.equal(r.code, 1, r.out); assert.match(r.out, /anyone can write \S*\/good\/x$/m)
  // an extended ACL on a folder above the roots is still found (only where getfacl can see one)
  if (realGetfacl && spawnSync('setfacl', ['-m', 'u:nobody:rwx', sub]).status === 0) {
    chmodSync(path.join(good, 'x'), 0o644)
    r = trust(PATH, `code_trust ${me} "$@"`, path.join(good, 'x'), sub); assert.equal(r.code, 1, r.out); assert.match(r.out, /extended ACLs on \S*\/good\/sub$/m)
  }
  // a missing link target fails closed
  rmSync(path.join(good, 'x')); symlinkSync(path.join(R, 'nowhere'), path.join(good, 'gone'))
  r = trust(PATH, `code_trust ${me} "$@"`, good); assert.equal(r.code, 1, r.out); assert.match(r.out, /the link \S*\/good\/gone leads nowhere/)
})

test('what one call passed is not remembered by the next: a folder opened in between is refused', t => {
  const R = trustedReleaseRoot('code-trust-memory-'); t.after(() => rmSync(R, { recursive: true, force: true }))
  const { PATH } = countingGetfacl(R, s => t.diagnostic(s))
  if (!gnu) return failsClosed(PATH, R)
  const dir = path.join(R, 'release'); mkdirSync(dir); writeFileSync(path.join(dir, 'f'), '')
  const r = trust(PATH, `me="$(id -un)"; code_trust "$me" "$1" || exit 10; chmod 777 "$1"; code_trust "$me" "$1/f"`, dir)
  assert.equal(r.code, 1, r.out); assert.match(r.out, /anyone can write \S*\/release$/)
})
