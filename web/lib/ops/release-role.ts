// Several releases of the app can run at once on one database: the live one, the previous one kept for rollback, and a
// candidate under test. They share the search queue, so each must know which searches are its own.
//   - The live release is the one the live link points at (DAZL_LIVE_LINK, e.g. the "current" symlink the deploy switches).
//     It runs every ordinary search, and any search tagged for its own build.
//   - Any other release runs only searches tagged for its own build: the ones it was asked for itself.
// With no link configured (a single instance: local work, staging) the process is the live one, as it always was.
import { realpathSync } from 'node:fs'
import { resolveServedCommit } from '../commit-marker.ts'

export function isLiveRelease(env: Record<string, string | undefined> = process.env, real: (path: string) => string = realpathSync): boolean {
  const link = env.DAZL_LIVE_LINK, own = env.DAZL_RELEASE
  if (!link || !own) return true
  // A link that cannot be read names no live release at all; refusing every search then would be an outage of its own.
  try { return real(link) === real(own) } catch { return true }
}

const COMMIT = /^[0-9a-f]{7,40}$/
/** This build, as a search can be tagged with it; null when the build does not know its own commit. */
export function ownBuild(env: Record<string, string | undefined> = process.env): string | null {
  const c = resolveServedCommit(env)
  return COMMIT.test(c) ? c : null
}

/** The tag a search created by this process carries: null on the live release, this build on any other. */
export function runOnTag(env: Record<string, string | undefined> = process.env, real?: (path: string) => string): string | null {
  return isLiveRelease(env, real) ? null : ownBuild(env)
}
