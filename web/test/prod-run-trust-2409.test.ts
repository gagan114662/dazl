// #2409 review: prod-run.sh runs the live release's backup code only when nobody but this user (or root) can change it
// (ops/backup/code-trust.sh). The real prod-run.sh, live-release.sh and code-trust.sh on a stand-in release, no age, no
// network. It always runs: on Linux (GNU find and stat, as on the box and CI) the refusals and the control below; without
// them the guard cannot inspect anything, so the test checks that it fails closed instead. Without getfacl on this machine
// a stand-in that reports no ACLs is put on PATH and the test says so; CI and the box use the real one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { repoRoot, trustedReleaseRoot } from './helpers/trusted-release-root.mts'

const gnu = spawnSync('find', ['/', '-maxdepth', '0', '-printf', '%u']).status === 0 && spawnSync('stat', ['-c', '%U', '/']).status === 0
const realAcl = spawnSync('sh', ['-c', 'command -v getfacl']).status === 0
const ops = path.join(repoRoot, 'ops/backup')

test('prod-run.sh: a release under a directory anyone can write is never run; the same release under its owner\'s directory is', t => {
  const R = trustedReleaseRoot('prod-run-trust-')
  t.after(() => rmSync(R, { recursive: true, force: true }))
  if (!realAcl) t.diagnostic('getfacl is not installed here: a stand-in reporting no extended ACLs is used')
  const bin = path.join(R, 'bin'); mkdirSync(bin)
  if (!realAcl) { writeFileSync(path.join(bin, 'getfacl'), '#!/bin/sh\nexit 0\n'); chmodSync(path.join(bin, 'getfacl'), 0o755) }
  const etc = path.join(R, 'etc'), ports = path.join(etc, 'ports'), backups = path.join(R, 'backups'), ran = path.join(R, 'ran')
  mkdirSync(ports, { recursive: true }); mkdirSync(backups)
  writeFileSync(path.join(etc, 'Caddyfile'), 'dazl.ai, www.dazl.ai {\n\treverse_proxy localhost:3105\n}\n')
  const release = (dir: string) => {   // a release whose backup entry point records that it ran
    mkdirSync(path.join(dir, 'ops/backup'), { recursive: true }); mkdirSync(path.join(dir, 'web/scripts/backup'), { recursive: true })
    writeFileSync(path.join(dir, 'web/scripts/backup/create-backup.ts'), '')
    writeFileSync(path.join(dir, 'ops/backup/run-backup.sh'), `#!/bin/bash\necho ran > '${ran}'\n`)
    writeFileSync(path.join(ports, '3105.conf'), `DAZL_RELEASE=${dir}\n`)
    return dir
  }
  const job = () => {
    rmSync(ran, { force: true }); rmSync(path.join(backups, '.backup-run-failed'), { force: true })
    const r = spawnSync('bash', [path.join(ops, 'prod-run.sh'), 'backup'], { encoding: 'utf8', timeout: 120_000,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME!, LIVE_CADDYFILE: path.join(etc, 'Caddyfile'), LIVE_PORTCONF_DIR: ports, BACKUP_DIR: backups } as unknown as NodeJS.ProcessEnv })
    return { code: r.status, out: r.stdout + r.stderr }
  }
  const marker = () => existsSync(path.join(backups, '.backup-run-failed')) ? readFileSync(path.join(backups, '.backup-run-failed'), 'utf8').trim() : null

  if (!gnu) {   // nothing can be inspected without GNU find and stat: even an owner's own release is refused, its code never runs
    t.diagnostic('no GNU find / stat here: checking that the guard fails closed')
    const r = (release(path.join(R, 'dazl-4567cdef-prod')), job())
    assert.equal(r.code, 1, r.out); assert.ok(!existsSync(ran), 'its code did not run'); assert.equal(marker(), 'owner')
    return
  }

  // like /tmp: sticky and writable by anyone
  const open = path.join(R, 'shared'); mkdirSync(open); chmodSync(open, 0o1777)
  let r = (release(path.join(open, 'dazl-0123abcd-prod')), job())
  assert.equal(r.code, 1, r.out); assert.match(r.out, /is not run as \S+: anyone can write \S*shared/); assert.ok(!existsSync(ran), 'its code did not run')
  assert.equal(marker(), 'owner', 'the refusal is recorded for backup-check')

  // control: the same release under a directory only its owner can write
  r = (release(path.join(R, 'dazl-4567cdef-prod')), job())
  assert.equal(r.code, 0, r.out); assert.equal(readFileSync(ran, 'utf8').trim(), 'ran'); assert.equal(marker(), null)

  // and a file inside it that anyone can write refuses it again
  chmodSync(path.join(R, 'dazl-4567cdef-prod/web/scripts/backup/create-backup.ts'), 0o666)
  r = job(); assert.equal(r.code, 1, r.out); assert.match(r.out, /anyone can write \S*create-backup\.ts/); assert.ok(!existsSync(ran))
})
