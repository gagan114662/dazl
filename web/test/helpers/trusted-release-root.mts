// Stand-in releases for tests that run ops/backup/prod-run.sh. Its guard (ops/backup/code-trust.sh, review of #2409) refuses
// a release with any directory above it that others can write, and /tmp is one: the guard is not loosened for tests, the
// stand-ins move instead. The parent is inside the checkout, owned by the test's user, mode 700, and removed by the caller.
import { chmodSync, mkdirSync, mkdtempSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
export function trustedReleaseRoot(prefix: string): string {
  const base = path.join(repoRoot, '.test-releases')
  mkdirSync(base, { recursive: true, mode: 0o700 }); chmodSync(base, 0o700)
  // say so here, plainly, rather than as a refusal deep inside a backup run
  for (let d = base; ; d = path.dirname(d)) {
    if (statSync(d).mode & 0o002) throw new Error(`${d} is writable by anyone: stand-in releases cannot live under it`)
    if (d === path.dirname(d)) break
  }
  return mkdtempSync(path.join(base, prefix))
}
