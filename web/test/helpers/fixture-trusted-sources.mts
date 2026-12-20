import { spawnSync } from 'node:child_process'

// Use the production guard before copying any tool into the fixture.
export function validateFixtureSources(guard: string, bootstrapPath: string, sources: readonly string[]): void {
  if (!sources.length) throw new Error('no fixture sources to validate')
  const unique = [...new Set(sources)]
  const r = spawnSync('bash', ['-c', '. "$1"; shift; code_trust "$(id -un)" "$@"', '--', guard, ...unique], {
    encoding: 'utf8', env: { PATH: bootstrapPath, HOME: process.env.HOME ?? '' } as unknown as NodeJS.ProcessEnv, timeout: 600_000,
  })
  if (r.error || r.status !== 0) throw new Error(`fixture source trust failed: ${r.error?.message ?? (r.stdout + r.stderr).trim()}`)
}
