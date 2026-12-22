#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// A path shared by either journey is deliberately broader than a direct import:
// an indirect dependency must not silently narrow the selected checks.
const backup = /^(ops\/backup\/|web\/scripts\/backup\/|web\/test\/helpers\/|web\/package(-lock)?\.json$|\.github\/ci\/backup-tests\.txt$|\.github\/scripts\/(trusted-test-root\.sh|ci-coverage-plan\.mjs)$|\.github\/workflows\/web-ci\.yml$)/
const backupTests = new Set(readFileSync(new URL('../ci/backup-tests.txt', import.meta.url), 'utf8').split(/\r?\n/).filter(Boolean).map(path => `web/${path}`))
const team = /^(\.github\/(workflows\/team-journey\.yml|scripts\/ci-coverage-plan\.mjs)|web\/(test\/(ui\/team\.ui\.mjs|smoke\/harness\.mjs|helpers\/)|app\/(app\/(settings\/|join\/)|sign-up\/|sign-in\/|api\/(auth\/|workspace\/))|lib\/(workspace|invite-return|auth)|package(-lock)?\.json$))/
const knownIsolated = /^(\.githooks\/|docs\/|ops\/backup\/|[^/]+\.md$)/

export function plan(paths, affected) {
  const reasons = (direct, label) => paths.flatMap(path => direct(path)
    ? [{ path, reason: `${label} dependency` }]
    : !knownIsolated.test(path) ? [{ path, reason: 'Unclassified or shared path; select conservatively' }] : [])
  const backupReasons = reasons(path => backup.test(path) || backupTests.has(path), 'Backup')
  const teamReasons = reasons(path => team.test(path), 'Team')
  return {
    version: 1,
    web: { run: paths.length === 0 || paths.some(path => !/^(ops\/|docs\/|[^/]+\.md$)/.test(path)), reason: 'Only ops, documentation and top-level Markdown changes skip the web shards.' },
    affected: { tests: affected, paths, reason: 'Existing affected-test selector maps the changed paths to tests; shared fixtures require the full tier.' },
    backup: { run: backupReasons.length > 0, reasons: backupReasons },
    team: { run: teamReasons.length > 0, reasons: teamReasons },
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [base, head = 'HEAD'] = process.argv.slice(2)
  if (!base) { console.error('usage: ci-coverage-plan.mjs <base> [head]'); process.exit(2) }
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
  const paths = git('diff', '--no-renames', '--name-only', '-z', `${base}...${head}`).split('\0').filter(Boolean)
  const affected = execFileSync(process.execPath, ['.github/scripts/affected-tests.mjs', base, head], { encoding: 'utf8' }).trim()
  console.log(JSON.stringify(plan(paths, affected), null, 2))
}
