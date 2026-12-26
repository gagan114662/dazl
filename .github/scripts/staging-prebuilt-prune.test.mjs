// Intent (review): a named staging rebuild and a push publish at the same time; neither may delete the other's files before its manifest exists.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const workflow = readFileSync(new URL('../workflows/staging-prebuilt.yml', import.meta.url), 'utf8')
const prune = workflow.split("      - name: Keep the newest 5 commits' assets\n")[1].split('        run: |\n')[1]
  .replace(/^ {10}/gm, '')
const old = '2020-01-01T00:00:00Z'
const recent = '2099-01-01T00:00:00Z'
const sha = char => char.repeat(40)
const asset = (id, sha, kind, created_at = old) => ({
  id, name: kind === 'manifest' ? `staging-prebuilt-${sha}.json` : `staging-${kind}-${sha}.tgz`, created_at,
})

function run(t, assets, failId = '', failure = 'gh: Server Error (HTTP 502)') {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-staging-prune-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'inventory.json'), JSON.stringify(assets))
  writeFileSync(join(dir, 'deleted'), '')
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env bash
set -eu
if [[ "$1" == api && "$2" == --paginate ]]; then
  jq -c '.[]' inventory.json
elif [[ "$1" == api && "$2" == -X && "$3" == DELETE ]]; then
  id=$(basename "$4")
  echo "$id" >> deleted
  [[ "$id" != "$FAIL_ID" ]] || { echo "$FAILURE" >&2; exit 1; }
else
  echo 17
fi
`, { mode: 0o755 })
  const result = spawnSync('bash', ['-c', prune], {
    cwd: dir,
    env: { ...process.env, PATH: dir + ':' + process.env.PATH, SHA: sha('c'), TAG: 'staging-prebuilt', REPO: 'fixture/dazl', FAIL_ID: failId, FAILURE: failure },
    encoding: 'utf8',
  })
  return { ...result, deleted: readFileSync(join(dir, 'deleted'), 'utf8').trim().split('\n').filter(Boolean) }
}

const keep = [...'12345'].map((char, i) => asset(i + 10, sha(char), 'manifest', `2025-01-0${i + 1}T00:00:00Z`))

test('a failed manifest deletion leaves its archives available', t => {
  const result = run(t, [...keep, asset(1, sha('a'), 'next'), asset(2, sha('a'), 'modules'), asset(3, sha('a'), 'manifest')], '3')
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(result.deleted, ['3'])
})

test('a file that another publish already deleted is done, not a failure', t => {
  const result = run(t, [...keep, asset(1, sha('a'), 'next'), asset(2, sha('a'), 'modules'), asset(3, sha('a'), 'manifest')], '3', 'gh: Not Found (HTTP 404)')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.deleted.sort(), ['1', '2', '3'])
})

test('prunes an entire expired set manifest first, and protects fresh, kept, current and unrelated assets', t => {
  const result = run(t, [
    ...keep, asset(1, sha('a'), 'next'), asset(2, sha('a'), 'modules'), asset(3, sha('a'), 'manifest'),
    asset(20, sha('b'), 'manifest'), asset(21, sha('b'), 'next', recent), asset(22, sha('b'), 'modules'),
    asset(23, sha('c'), 'manifest'), asset(24, sha('c'), 'next'), asset(25, sha('5'), 'next'),
    { id: 26, name: `release-notes-${sha('a')}.txt`, created_at: old },
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.deleted[0], '3')
  assert.deepEqual(result.deleted.slice(1).sort(), ['1', '2'])
})
