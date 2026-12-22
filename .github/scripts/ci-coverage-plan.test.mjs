import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { plan } from './ci-coverage-plan.mjs'
import { audit } from './ci-coverage-audit.mjs'

// DAZL-147 approved the hook-only, auth-only and backup-only coverage cases.
test('approved path cases select their consumers and conservatively cover shared code', () => {
  const hook = plan(['.githooks/pre-commit'], 'test/pre-commit-hook.test.ts')
  assert.equal(hook.backup.run, false)
  assert.equal(hook.team.run, false)
  assert.equal(hook.web.run, true)
  const auth = plan(['web/app/api/auth/signin/route.ts'], 'ALL')
  assert.equal(auth.team.run, true)
  assert.deepEqual(auth.team.reasons, [{ path: 'web/app/api/auth/signin/route.ts', reason: 'Team dependency' }])
  const backup = plan(['ops/backup/code-trust.sh'], 'test/code-trust-memory.test.ts')
  assert.equal(backup.backup.run, true)
  assert.equal(backup.web.run, false)
  assert.deepEqual(backup.backup.reasons, [{ path: 'ops/backup/code-trust.sh', reason: 'Backup dependency' }])
  const shared = plan(['web/lib/auth-gate.ts'], 'ALL')
  assert.equal(shared.backup.run, true)
  assert.equal(shared.team.run, true)
})

// The hook selector must read the actual tracked hook and the actual test consumer.
test('approved hook case reaches the existing affected-test selector', () => {
  const source = execFileSync('git', ['log', '-1', '--format=%H', '--', '.githooks/pre-commit'], { encoding: 'utf8' }).trim()
  const parent = `${source}^`
  const result = JSON.parse(execFileSync(process.execPath, ['.github/scripts/ci-coverage-plan.mjs', parent, source], { encoding: 'utf8' }))
  assert.match(result.affected.tests, /test\/pre-commit-hook\.test\.ts/)
})

// Hosted branch protection on the audited main uses this name and GitHub Actions app id.
test('approved shadow audit rejects missing, stale and skipped required checks', () => {
  const head = '845177ae87a72b538bb8d6695fa5229b91b6c5b9'
  const required = [{ context: 'test-sqlite', app_id: 15368 }]
  const check = { id: 157733672060, name: 'test-sqlite', head_sha: head, status: 'completed', conclusion: 'success', app: { id: 15368 } }
  const run = (checks, staleChecks = []) => audit({ head, required, expected: [], checks, statuses: [], staleChecks })[0].result
  assert.equal(run([check]), 'success')
  assert.equal(run([]), 'missing or not run')
  assert.equal(run([], [{ ...check, head_sha: '6bc51a94416a6f0e8cc34b2dfdb2626eff9cc9df' }]), 'stale')
  assert.equal(run([{ ...check, conclusion: 'skipped' }]), 'unexpectedly skipped')
  assert.equal(run([{ ...check, app: { id: 1 } }]), 'missing or not run')
})
