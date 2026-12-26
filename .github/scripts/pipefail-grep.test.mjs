// `printf '%s\n' "$text" | grep -q WORD` under `set -o pipefail` fails at random. grep -q stops at its first match; if printf still has
// text to write, that write fails and pipefail turns a match into "no match". It reported a good backup restore as FAILED on main three
// times (docs/NEVER-AGAIN.md 18). Write [[ $text == *WORD* ]], or `grep -q WORD <<< "$text"`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
export const piped = text => /pipefail/.test(text)
  ? text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n').match(/\b(?:printf|echo)\b[^|\n]*\$[^|\n]*\|\s*grep\s+(?:-\w+\s+)*-\w*q/g)?.length ?? 0 : 0

// Lines from before this rule. Each pipes a few words, which printf hands over in one write. A number here may go down, never up.
const known = {
  'ops/backup-inventory.sh': 1, 'ops/prod/deploy-prod.sh': 2, 'ops/prod/legacy-v1/deploy-prod.sh': 3, 'ops/release/rehearse-pages.sh': 2,
  'ops/staging/deploy.sh': 1, 'ops/staging/e2e-test.sh': 2, 'ops/staging/fixture-988/fixture-988.sh': 5,
}

test('no new script pipes a variable into grep -q under pipefail', () => {
  const files = execFileSync('git', ['ls-files', '*.sh', '.github/workflows/*.yml'], { cwd: root, encoding: 'utf8' }).trim().split('\n')
  const now = Object.fromEntries(files.map(f => [f, piped(readFileSync(root + f, 'utf8'))]).filter(([, n]) => n))
  for (const [f, n] of Object.entries(now)) assert.ok(n <= (known[f] ?? 0), `${f}: ${n} times "printf ... | grep -q" under pipefail. It fails at random: use [[ $text == *word* ]] or grep -q word <<< "$text"`)
})

test('the pattern is real, is recognised, and the two safe forms are not', () => {
  const lines = 'text=$(echo WORD; for i in $(seq 1 20000); do echo "line $i of the output"; done)\n'
  const run = check => spawnSync('bash', ['-c', `set -euo pipefail\n${lines}${check}`]).status
  const bad = `printf '%s\\n' "$text" | grep -q WORD`
  assert.notEqual(run(bad), 0, 'the match is there and the pipe still fails')
  assert.equal(piped(`set -euo pipefail\n${bad}`), 1)
  for (const good of ['[[ $text == *WORD* ]]', 'grep -q WORD <<< "$text"']) { assert.equal(run(good), 0); assert.equal(piped(`set -euo pipefail\n${good}`), 0) }
})
