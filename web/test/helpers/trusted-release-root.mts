import { mirrorExecutablePath } from './fixture-path-mirror.mts'
import { selectTrustedFixtureSources, validateFixtureSources } from './fixture-trusted-sources.mts'
// Stand-in releases for tests that run ops/backup/prod-run.sh. Its guard (ops/backup/code-trust.sh, review of #2409) refuses
// a release when anything it would execute or load, or any directory above that, can be changed by an account other than
// the job's user or root: a directory anyone can write (/tmp), an untrusted owner, an extended ACL. The guard is not
// loosened for tests; the stand-ins move instead, and they hold copies of the code, never links back into the checkout
// (the guard follows links, and a checkout can sit under such a directory: GitHub's runner's /home carries an ACL).
//
// Where: DAZL_TEST_TRUSTED_ROOT when set (CI sets it with .github/scripts/trusted-test-root.sh: outside /home, owned by
// the job's user, 0700). In CI it is required: without it these tests fail, they never skip. Elsewhere it defaults to
// <checkout>/.test-releases (mode 700). Callers remove what they create.
// What runs the job: jobPath(root) uses a copied Node and a validated mirror of usable system PATH entries on GNU hosts.
// It never uses the caller PATH or setup-node directory; non-GNU hosts retain the original fail-closed system PATH.
// On the box Node is root's (/usr/bin); the copy stands in for that, owned by the job user, 755.
// Before a test relies on it, assertTrusted runs the real code_trust over what the job would run and fails with its
// reason. In CI the real getfacl is required; a stand-in that reports no ACLs is allowed only off CI, and is said.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const web = path.join(repoRoot, 'web')
export const inCI = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true'
export const realGetfacl = spawnSync('sh', ['-c', 'command -v getfacl']).status === 0

export function trustedReleaseRoot(prefix: string): string {
  const given = process.env.DAZL_TEST_TRUSTED_ROOT
  if (inCI && !given) throw new Error('CI without DAZL_TEST_TRUSTED_ROOT (.github/scripts/trusted-test-root.sh): no trusted place for stand-in releases')
  if (given && !path.isAbsolute(given)) throw new Error(`DAZL_TEST_TRUSTED_ROOT is not an absolute path: ${given}`)
  const base = given ?? path.join(repoRoot, '.test-releases')
  if (!given) { mkdirSync(base, { recursive: true, mode: 0o700 }); chmodSync(base, 0o700) }
  if (!existsSync(base)) throw new Error(`DAZL_TEST_TRUSTED_ROOT ${base} does not exist`)
  // say so here, plainly, rather than as a refusal deep inside a backup run
  if ((statSync(base).mode & 0o077) !== 0) throw new Error(`${base} is not mode 700`)
  for (let d = base; ; d = path.dirname(d)) {
    if (statSync(d).mode & 0o002) throw new Error(`${d} is writable by anyone: stand-in releases cannot live under it`)
    if (d === path.dirname(d)) break
  }
  return mkdtempSync(path.join(base, prefix))
}

const SYSTEM_PATH = ['/usr/sbin', '/usr/bin', '/sbin', '/bin']
// Copy usable system PATH entries only after the real guard validates their targets.
export function jobPath(root: string, note: (s: string) => void): string {
  const acl = aclStandIn(root, note)
  const bin = path.join(root, 'node-bin'); mkdirSync(bin, { recursive: true, mode: 0o755 })
  const node = path.join(bin, 'node')
  const nodeSource = realpathSync(process.execPath)
  const copyNode = () => { if (!existsSync(node)) { copyFileSync(nodeSource, node); chmodSync(node, 0o755) } }
  const bootstrap = acl + SYSTEM_PATH.join(':')
  const probe = { env: { PATH: bootstrap } as unknown as NodeJS.ProcessEnv, stdio: 'ignore' as const }
  const gnu = spawnSync('find', ['/', '-maxdepth', '0', '-printf', '%u'], probe).status === 0 && spawnSync('stat', ['-c', '%U', '/'], probe).status === 0
  if (!gnu) { copyNode(); return acl + [bin, ...SYSTEM_PATH].join(':') } // existing fail-closed path on non-GNU hosts
  const tools = path.join(root, 'system-bin')
  const validate = (sources: readonly string[]) => validateFixtureSources(path.join(repoRoot, 'ops/backup/code-trust.sh'), bootstrap, sources)
  validate([nodeSource])
  copyNode()
  validate([node])
  mirrorExecutablePath(SYSTEM_PATH, tools, validate, sources => selectTrustedFixtureSources(sources, validate))
  return acl + [bin, tools].join(':')
}

// A stand-in getfacl reporting no ACLs, only off CI and only when there is no real one; returns a PATH prefix ('' if none).
export function aclStandIn(dir: string, note: (s: string) => void): string {
  if (realGetfacl) return ''
  if (inCI) throw new Error('CI without getfacl: extended ACLs cannot be checked, and CI never uses a stand-in')
  const bin = path.join(dir, 'acl-standin-bin'); mkdirSync(bin, { recursive: true })
  writeFileSync(path.join(bin, 'getfacl'), '#!/bin/sh\nexit 0\n'); chmodSync(path.join(bin, 'getfacl'), 0o755)
  note('getfacl is not installed here: a stand-in reporting no extended ACLs is used (never in CI)')
  return bin + ':'
}

// Copies of this checkout's web (with node_modules, followed if it is itself a link) and ops into release/: no links back.
export function copyRelease(release: string): void {
  mkdirSync(path.join(release, 'web'), { recursive: true })
  const items = readdirSync(web).filter(n => n !== '.next').map(n => path.join(web, n))
  for (const [from, to] of [[items, path.join(release, 'web')], [[path.join(repoRoot, 'ops')], release]] as [string[], string][]) {
    const r = spawnSync('cp', ['-a', '-H', ...from, to + '/'], { encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`copying the release failed: ${r.stderr}`)
  }
}

// The real code_trust over the release and every PATH directory, as prod-run.sh would run it; throws with its reason.
export function assertTrusted(release: string, PATH: string): void {
  const roots = [release, ...PATH.split(':').filter(d => d && existsSync(d))]
  const r = spawnSync('bash', ['-c', '. "$1"; shift; code_trust "$(id -un)" "$@"', 'trust', path.join(repoRoot, 'ops/backup/code-trust.sh'), ...roots],
    { encoding: 'utf8', env: { PATH, HOME: process.env.HOME ?? '' } as unknown as NodeJS.ProcessEnv, timeout: 600_000 })
  if (r.status !== 0) throw new Error(`the stand-in release would be refused by prod-run.sh's guard (not loosened for tests): ${(r.stdout + r.stderr).trim()}`)
}
