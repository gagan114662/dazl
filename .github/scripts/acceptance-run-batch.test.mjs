// Refusal control (Hermes-PC fix A3): healthy pages + a broken feature must FAIL, and only passing issues get a PASS line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const RUN = new URL('../../ops/acceptance/run-batch.mjs', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'acc-'))
const ok = join(dir, 'pages-ok.sh'); writeFileSync(ok, 'echo "pages 200"; exit 0\n')
const broken = join(dir, 'feature-broken.sh'); writeFileSync(broken, 'echo "pages 200 but feature returned no leads"; exit 1\n')
const run = (list) => { const m = join(dir, `m${Math.random()}.json`); writeFileSync(m, JSON.stringify(list)); return spawnSync(process.execPath, [RUN, m, 'https://x.test', 'abc'], { encoding: 'utf8' }) }

test('healthy pages plus a broken feature FAILS the batch, and the broken issue gets no PASS line', () => {
  const r = run([{ issue: 1, check: ok }, { issue: 2, check: broken }])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /PASS #1\b/)
  assert.doesNotMatch(r.stdout, /PASS #2\b/)
  assert.match(r.stdout, /FAIL #2/)
})
test('all checks passing exits 0 with a PASS line per issue', () => {
  const r = run([{ issue: 1, check: ok }, { issue: 3, check: ok, evidenceOnly: false }])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /PASS #1\b/); assert.match(r.stdout, /PASS #3\b/)
})
test('#2253 beta pricing parity contributes evidence without marking the release issue passed', () => {
  const manifest = new URL('../../ops/acceptance/batches/beta-parity.json', import.meta.url)
  const list = JSON.parse(readFileSync(manifest, 'utf8')).map(entry => ({ ...entry, check: ok }))

  const r = run([...list, { issue: 3, check: ok }])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /Supporting evidence \(prod abc\): #2253\b/)
  assert.doesNotMatch(r.stdout, /PASS #2253\b/)
  assert.match(r.stdout, /Quest live check \(prod abc\): PASS #3\b/)
})
test('a failing evidence-only check still fails the batch', () => {
  const r = run([{ issue: 2253, check: broken, evidenceOnly: true }])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /FAIL #2253/)
  assert.doesNotMatch(r.stdout, /Supporting evidence/)
})
test('invalid evidence flags stop the batch before any check runs', () => {
  for (const evidenceOnly of ['true', 'false', null, 1]) {
    const r = run([{ issue: 3, check: ok }, { issue: 2253, check: ok, evidenceOnly }])
    assert.equal(r.status, 1)
    assert.match(r.stdout, /FAIL #2253: evidenceOnly must be a boolean/)
    assert.doesNotMatch(r.stdout, /PASS #|pages 200/)
  }
})
test('duplicate issue entries stop the batch before a passing check can mask a failure', () => {
  const r = run([{ issue: 2253, check: ok }, { issue: 2253, check: broken }])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /FAIL #2253: duplicate issue/)
  assert.doesNotMatch(r.stdout, /PASS #|pages 200/)
})
test('a malformed row stops the batch without running an earlier valid entry', () => {
  const r = run([{ issue: 3, check: ok }, null])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /FAIL entry 2: expected an object/)
  assert.doesNotMatch(r.stdout, /PASS #|pages 200/)
})
test('a directory is not runnable as a check and stops the batch before any PASS', () => {
  const r = run([{ issue: 3, check: ok }, { issue: 2253, check: dir }])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /FAIL #2253: missing or invalid check/)
  assert.doesNotMatch(r.stdout, /PASS #|pages 200/)
})
test('empty manifest FAILS (nothing proven)', () => { assert.equal(run([]).status, 1) })
test('missing check script FAILS that issue', () => {
  const r = run([{ issue: 4, check: join(dir, 'nope.sh') }]); assert.equal(r.status, 1); assert.doesNotMatch(r.stdout, /PASS #4/)
})
test('a failed check shows every one of its FAIL lines, not only its last three lines', () => {
  const many = join(dir, 'many-steps.sh')
  writeFileSync(many, 'echo "ok: health"; echo "FAIL: step one"; echo "FAIL: step two"; echo "ok: a"; echo "ok: b"; echo "2 step(s) failed"; exit 1\n')
  const r = run([{ issue: 5, check: many }])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /#5 FAIL: step one/)
  assert.match(r.stdout, /#5 FAIL: step two/)
})
