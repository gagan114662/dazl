import { spawnSync } from 'node:child_process'
export class FixtureSourceRejected extends Error {}

// Use the production guard before copying any tool into the fixture.
export function validateFixtureSources(guard: string, bootstrapPath: string, sources: readonly string[]): void {
  if (!sources.length) throw new Error('no fixture sources to validate')
  const unique = [...new Set(sources)]
  const r = spawnSync('bash', ['-c', '. "$1"; shift; code_trust "$(id -un)" "$@"', '--', guard, ...unique], {
    encoding: 'utf8', env: { PATH: bootstrapPath, HOME: process.env.HOME ?? '' } as unknown as NodeJS.ProcessEnv, timeout: 600_000,
  })
  if (r.error || r.status !== 0) {
    const message = `fixture source trust failed: ${r.error?.message ?? (r.stdout + r.stderr).trim()}`
    if (!r.error && r.status === 1) throw new FixtureSourceRejected(message)
    throw new Error(message)
  }
}

// Guard rejection includes uninspectable sources; omit them. Spawn, timeout and other non-rejection errors remain fatal.
export function selectTrustedFixtureSources(sources: readonly string[], validate: (sources: readonly string[]) => void): string[] {
  if (!sources.length) throw new Error('no fixture sources to validate')
  let firstFailure: FixtureSourceRejected | undefined
  const visit = (batch: readonly string[]): string[] => {
    try {
      validate(batch)
      return [...batch]
    } catch (error) {
      if (!(error instanceof FixtureSourceRejected)) throw error
      firstFailure ??= error
      if (batch.length === 1) return []
      const middle = Math.floor(batch.length / 2)
      return [...visit(batch.slice(0, middle)), ...visit(batch.slice(middle))]
    }
  }
  const selected = visit([...new Set(sources)])
  if (!selected.length) throw firstFailure ?? new Error('no trusted fixture sources')
  return selected
}
