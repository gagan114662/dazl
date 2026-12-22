// Refusal control (Hermes-PC fix A3): healthy pages + a broken feature must FAIL, and only passing issues get a PASS line.
import { inventory } from '../../ops/acceptance/coverage.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const RUN = new URL('../../ops/acceptance/run-batch.mjs', import.meta.url).pathname
const PROD_DEPLOY = new URL('../workflows/prod-deploy.yml', import.meta.url).pathname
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

test('partial evidence never inflates the complete issue count, including a mixed failure', () => {
  const partial = { issue: 2253, check: ok, evidenceOnly: true }
  const only = run([partial])
  assert.equal(only.status, 0)
  assert.match(only.stdout, /0 complete checks passed, 1 supporting check passed, 0 failed/)
  assert.doesNotMatch(only.stdout, /PASS #|1\/1 issue checks passed/)
  const mixed = run([partial, { issue: 2, check: broken }, { issue: 3, check: ok }])
  assert.equal(mixed.status, 1)
  assert.match(mixed.stdout, /1 complete check passed, 1 supporting check passed, 1 failed/)
})
test('a reported failed step cannot earn credit even if the script exits zero', () => {
  const script = join(dir, 'failed-step.sh')
  writeFileSync(script, 'echo "FAIL: missing buyer" >&2; echo "done"; exit 0\n')
  assert.equal(spawnSync('bash', [script]).status, 0)
  for (const evidenceOnly of [true, false]) {
    const r = run([{ issue: 5, check: script, evidenceOnly }])
    assert.equal(r.status, 1)
    assert.match(r.stdout, /FAIL #5/)
    assert.doesNotMatch(r.stdout, /PASS #|Supporting evidence/)
  }
})

test('coverage preserves unassigned issues and distinguishes partial checks from declarations', () => {
  const issues = [{ number: 1 }, { issue_number: 2 }, { number: 3 }]
  const manifest = [{ issue: 1, check: ok }, { issue: 2, check: ok, evidenceOnly: true }, { issue: 4, check: broken }]
  assert.deepEqual(inventory(issues, manifest), {
    open: 3, noEntry: [3], supportingOnly: [2], declaredComplete: [1], outsideOpenList: [4], criterionLinked: [],
  })
  assert.throws(() => inventory([...issues, issues[0]], manifest), /Duplicate issue/)
  assert.throws(() => inventory(issues, [...manifest, manifest[0]]), /Duplicate check/)
  assert.throws(() => inventory(issues, [{ issue: 1, check: ok, evidenceOnly: 'true' }]), /Invalid check/)
  assert.throws(() => inventory([{ number: 7, pull_request: {} }], manifest), /open issues/)
})

test('production acceptance reports every open issue coverage before running checks', () => {
  const source = readFileSync(PROD_DEPLOY, 'utf8')
  assert.equal(source.match(/^\s+issues: read$/gm)?.length, 2)
  const fetchIssues = 'gh issue list --repo "$GITHUB_REPOSITORY" --state open --limit 1000 --json number,state > "$OPEN_ISSUES"'
  const report = 'node ops/acceptance/coverage.mjs "$MANIFEST" < "$OPEN_ISSUES"'
  const checks = 'node ops/acceptance/run-batch.mjs "$MANIFEST" https://dazl.ai "$SHA"'
  assert.ok(source.includes(fetchIssues))
  assert.ok(source.indexOf(report) > source.indexOf(fetchIssues))
  assert.ok(source.indexOf(checks) > source.indexOf(report))
})

// Intent (task goal): "run-batch printing a failed check's real reason, since the four #2253 failures on Dec 19 left none".
// The check below fails the way beta-parity.mjs does: an assertion, whose stack's last lines name no reason.
test('a failed check shows the message of its assertion, not only the tail of its stack', () => {
  const assertion = join(dir, 'assertion.mjs')
  writeFileSync(assertion, "import assert from 'node:assert/strict'\nfunction deep() { assert.equal(1, 2, 'unhealthy or unexpected revision at https://staging.dazl.ai') }\nfunction a() { deep() }\nfunction b() { a() }\nb()\n")
  const r = run([{ issue: 2253, check: assertion }])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /#2253 .*unhealthy or unexpected revision at https:\/\/staging\.dazl\.ai/)
})
test('a check that cannot start says why', () => {
  const noExec = join(dir, 'not-a-script.sh'); writeFileSync(noExec, 'exit 0\n')
  const m = join(dir, 'm-timeout.json'); writeFileSync(m, JSON.stringify([{ issue: 6, check: noExec }]))
  const r = spawnSync(process.execPath, [RUN, m, 'https://x.test', 'abc'], { encoding: 'utf8', env: { ...process.env, PATH: '/nonexistent' } })
  assert.equal(r.status, 1)
  assert.match(r.stdout, /#6 .*(ENOENT|spawn)/)
})
// Intent (task goal): the same check list runs on staging first; Quest closes issues on the "Quest live check (prod ...)" line.
test('a pass on staging never prints the line issues are closed on', () => {
  const m = join(dir, 'm-staging.json'); writeFileSync(m, JSON.stringify([{ issue: 1, check: ok }]))
  const r = spawnSync(process.execPath, [RUN, m, 'https://staging.dazl.ai', 'abc'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /Staging check \(abc\): ok #1\b/)
  assert.doesNotMatch(r.stdout, /Quest live check/)
})

// Intent (review): a synthetic staging batch served on loopback must not print the production issue-pass line either.
test('a pass against a loopback service never prints the line issues are closed on', () => {
  const m = join(dir, 'm-loopback.json'); writeFileSync(m, JSON.stringify([{ issue: 1, check: ok }]))
  const r = spawnSync(process.execPath, [RUN, m, 'http://127.0.0.1:3200', 'abc'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /Staging check \(abc\): ok #1\b/)
  assert.doesNotMatch(r.stdout, /Quest live check/)
})

// Intent (review): a failing step's reason is kept when the check indents its FAIL line, the way it is detected.
test('a failed check keeps the reason of an indented FAIL line that is not among its last lines', () => {
  const indented = join(dir, 'indented-fail.sh')
  writeFileSync(indented, 'echo "ok: health"; echo "  FAIL: no sign-in page"; echo "ok: a"; echo "ok: b"; echo "ok: c"; echo "1 step(s) failed"; exit 1\n')
  const r = run([{ issue: 6, check: indented }])
  assert.equal(r.status, 1)
  assert.match(r.stdout, /#6\s+FAIL: no sign-in page/)
})
