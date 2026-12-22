// Per-criterion proof receipts (DAZL-147 part 3): a criterion is verified only by a receipt for its current words, on
// production, at the deployed revision, after the last reopen. Fixtures mirror the real manifest shape and a checklist
// issue body; no tenant data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inventory } from '../../ops/acceptance/coverage.mjs'
import { criteriaFromBody, reportIssue, prepareClose, receiptsFromComments, renderReceiptComment, buildScriptedReceipt, rejections } from '../../ops/acceptance/receipts.mjs'

const RUN = new URL('../../ops/acceptance/run-batch.mjs', import.meta.url).pathname
const CLI = new URL('../../ops/acceptance/receipts.mjs', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'rcpt-'))
const DEPLOYED = 'a'.repeat(40), OLD = 'b'.repeat(40), MAIN = 'c'.repeat(40)
const body = '## Remaining\n- [ ] Dates on lead cards follow the buyer locale\n- [x] Contacts keep their country prefix\nnot a criterion'
const issue = { number: 2250, body }
const [c1, c2] = criteriaFromBody(body)
const receipt = (c, over = {}) => ({
  receipt: 1, issue: 2250, criterion: { id: c.id, revision: c.revision },
  check: { kind: 'scripted', id: 'ops/acceptance/checks/localized-event-dates-2250.sh', digest: 'd'.repeat(64) },
  environment: { kind: 'prod', host: 'dazl.ai' }, revision: DEPLOYED, observedAt: '2026-12-22T15:00:00.000Z', result: 'pass',
  scope: 'complete', evidence: { runId: '99', runUrl: 'https://github.example/runs/99' }, ...over,
})
const ctx = { issue: 2250, criteria: [c1, c2], deployed: DEPLOYED, mainCommit: MAIN, noDeploy: false, lastReopenedAt: null }

test('criteria come from the issue checklist; editing the words changes the revision, a ticked box does not', () => {
  assert.deepEqual(criteriaFromBody(body).map(c => c.id), ['c1', 'c2'])
  assert.notEqual(criteriaFromBody('- [ ] one')[0].revision, criteriaFromBody('- [ ] two')[0].revision)
  assert.equal(criteriaFromBody('- [ ] One  thing')[0].revision, criteriaFromBody('- [x] one thing')[0].revision)
})

test('a complete prod receipt at the deployed revision verifies its criterion; one of two is partial, none is blocked', () => {
  assert.deepEqual(rejections(receipt(c1), ctx), [])
  const partial = reportIssue({ issue, receipts: [receipt(c1)], deployed: DEPLOYED })
  assert.equal(partial.status, 'partial'); assert.deepEqual(partial.missing, ['c2'])
  assert.equal(reportIssue({ issue, receipts: [receipt(c1), receipt(c2)], deployed: DEPLOYED }).status, 'ready')
  assert.equal(reportIssue({ issue, receipts: [], deployed: DEPLOYED }).status, 'blocked')
  assert.equal(reportIssue({ issue: { number: 1, body: 'no list' }, receipts: [] }).status, 'blocked')
})

test('each bad receipt is rejected for its own named reason', () => {
  const cases = [
    ['staging-only', receipt(c1, { environment: { kind: 'staging', host: 'staging.dazl.ai' } })],
    ['supporting-only', receipt(c1, { scope: 'supporting' })],
    ['unlinked', receipt(c1, { issue: 7 })],
    ['unlinked', receipt({ id: 'c9', revision: 'x' })],
    ['stale', receipt(c1, { criterion: { id: 'c1', revision: 'oldoldoldold' } })],
    ['wrong revision', receipt(c1, { revision: OLD })],
    ['pre-reopen', receipt(c1, { observedAt: '2026-12-20T00:00:00.000Z' })],
    ['incomplete', receipt(c1, { revision: 'abc1234' })],
    ['incomplete', receipt(c1, { evidence: {} })],
    ['not a pass', receipt(c1, { result: 'fail' })],
  ]
  for (const [reason, r] of cases) {
    const why = rejections(r, { ...ctx, lastReopenedAt: '2026-12-21T00:00:00.000Z' })
    assert.ok(why.some(x => x.startsWith(reason)), `${reason}: ${JSON.stringify(why)}`)
    const rep = reportIssue({ issue, receipts: [r], deployed: DEPLOYED, lastReopenedAt: '2026-12-21T00:00:00.000Z' })
    assert.equal(rep.rows[0].state, 'missing')
  }
  const invalidReopen = rejections(receipt(c1), { ...ctx, lastReopenedAt: 'not-a-time' })
  assert.ok(invalidReopen.some(x => x === 'incomplete: invalid reopenedAt time'), JSON.stringify(invalidReopen))
  assert.equal(reportIssue({ issue, receipts: [receipt(c1)], deployed: DEPLOYED, lastReopenedAt: 'not-a-time' }).rows[0].state, 'missing')
})

test('a good receipt still counts beside rejected ones, and rejected ones are listed under the criterion', () => {
  const rep = reportIssue({ issue, receipts: [receipt(c1, { revision: OLD }), receipt(c1)], deployed: DEPLOYED })
  assert.equal(rep.rows[0].state, 'verified'); assert.equal(rep.rows[0].rejected.length, 1)
})

test('a no-deploy issue verifies on a repo receipt at the main commit, never on a prod one', () => {
  const repo = receipt(c1, { environment: { kind: 'repo', host: '' }, revision: MAIN })
  const labels = ['no-deploy']
  assert.equal(reportIssue({ issue: { number: 2250, body: '- [ ] ' + c1.text }, labels, receipts: [repo], mainCommit: MAIN }).status, 'ready')
  assert.equal(reportIssue({ issue: { number: 2250, body: '- [ ] ' + c1.text }, labels: [{ name: 'no-deploy' }], receipts: [repo], mainCommit: MAIN }).status, 'ready')
  assert.ok(rejections(repo, ctx).some(x => x.startsWith('wrong environment')))
  assert.ok(rejections(receipt(c1), { ...ctx, noDeploy: true }).some(x => x.startsWith('wrong environment')))
  assert.ok(rejections({ ...repo, revision: OLD }, { ...ctx, noDeploy: true }).some(x => x.startsWith('wrong revision')))
})

test('reviewer receipts count only from a maintainer who names themself and links evidence', () => {
  const r = receipt(c1, { check: { kind: 'reviewer', id: 'reviewer:rev', digest: undefined }, evidence: { reviewer: 'rev', url: 'https://github.example/c/1' } })
  const comment = (assoc, login) => ({ body: renderReceiptComment(r), author_association: assoc, user: { login } })
  assert.equal(receiptsFromComments([comment('MEMBER', 'rev')]).length, 1)
  assert.equal(receiptsFromComments([comment('NONE', 'rev')]).length, 0)
  assert.equal(receiptsFromComments([comment('MEMBER', 'someone-else')]).length, 0)
  assert.deepEqual(rejections(receiptsFromComments([comment('OWNER', 'rev')])[0], ctx), [])
  assert.ok(rejections({ ...r, evidence: { reviewer: 'rev' } }, ctx).some(x => x.startsWith('incomplete')))
})

test('receipt markers in quoted or code content never count as maintainer proof', () => {
  const r = receipt(c1, { check: { kind: 'reviewer', id: 'reviewer:rev', digest: undefined }, evidence: { reviewer: 'rev', url: 'https://github.example/c/1' } })
  const own = renderReceiptComment(r)
  const marker = own.split('\n')[0]
  const comment = body => ({ body, author_association: 'MEMBER', user: { login: 'rev' } })
  assert.equal(receiptsFromComments([comment(own)]).length, 1)
  const cited = [
    `> ${marker}`,
    `> copied receipt\n${marker}\n\noutside quote only`,
    `\`\`\`json\n${marker}\n\`\`\``,
    `<pre>${marker}</pre>`,
    `<code>${marker}</code>`,
    `<blockquote>${marker}</blockquote>`,
    `    ${marker}`,
    `discussion \`${marker}\``,
  ]
  for (const body of cited) assert.equal(receiptsFromComments([comment(body)]).length, 0, body)
})

test('close preparation: shadow keeps the draft and reports; enforce releases it only when ready; nothing is sent', () => {
  const partial = reportIssue({ issue, receipts: [receipt(c1)], deployed: DEPLOYED })
  const ready = reportIssue({ issue, receipts: [receipt(c1), receipt(c2)], deployed: DEPLOYED })
  assert.deepEqual(prepareClose({ report: partial, draft: 'D' }), { mode: 'shadow', draft: 'D', status: 'partial', missing: ['c2'], wouldBlock: true })
  assert.equal(prepareClose({ report: partial, draft: 'D', mode: 'enforce' }).draft, null)
  assert.equal(prepareClose({ report: ready, draft: 'D', mode: 'enforce' }).draft, 'D')
  assert.throws(() => prepareClose({ report: ready, draft: 'D', mode: 'x' }))
  const src = readFileSync(new URL('../../ops/acceptance/receipts.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /fetch\(|https?\.request|spawn|writeFile/)
})

test('run-batch writes one receipt per declared criterion for a passing check and none for a failing one; PASS lines are unchanged', () => {
  const ok = join(dir, 'ok.sh'); writeFileSync(ok, 'echo fine\n')
  const bad = join(dir, 'bad.sh'); writeFileSync(bad, 'echo "FAIL: nope"; exit 1\n')
  const m = join(dir, 'm.json'), out = join(dir, 'r.json')
  writeFileSync(m, JSON.stringify([
    { issue: 2250, check: ok, evidenceOnly: true, criteria: [{ id: 'c1', revision: c1.revision }, { id: 'c2', revision: c2.revision }] },
    { issue: 3, check: bad, criteria: [{ id: 'c1', revision: 'x' }] },
    { issue: 4, check: ok },
  ]))
  const r = spawnSync(process.execPath, [RUN, m, 'https://dazl.ai', DEPLOYED, '--receipts-out', out], { encoding: 'utf8', env: { ...process.env, GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7' } })
  assert.equal(r.status, 1)
  assert.match(r.stdout, /Supporting evidence \(prod a{40}\): #2250/)
  assert.match(r.stdout, /Quest live check \(prod a{40}\): PASS #4/)
  const got = JSON.parse(readFileSync(out, 'utf8'))
  assert.deepEqual(got.map(x => [x.issue, x.criterion.id, x.scope, x.environment.kind, x.revision === DEPLOYED, x.evidence.runUrl]),
    [[2250, 'c1', 'supporting', 'prod', true, 'https://github.example/o/r/actions/runs/7'], [2250, 'c2', 'supporting', 'prod', true, 'https://github.example/o/r/actions/runs/7']])
  assert.equal(got[0].check.digest.length, 64)
  // a supporting receipt from the runner never verifies a criterion
  assert.equal(reportIssue({ issue, receipts: got, deployed: DEPLOYED }).status, 'blocked')
  // the same run against a non-prod URL is staging-only
  const s = spawnSync(process.execPath, [RUN, m, 'https://staging.example', DEPLOYED, '--receipts-out', out], { encoding: 'utf8' })
  assert.equal(JSON.parse(readFileSync(out, 'utf8'))[0].environment.kind, 'staging'); assert.equal(s.status, 1)
})

test('run-batch refuses malformed criteria before running any check', () => {
  const ok = join(dir, 'ok2.sh'); writeFileSync(ok, 'echo fine\n')
  const m = join(dir, 'm2.json'); writeFileSync(m, JSON.stringify([{ issue: 1, check: ok }, { issue: 2, check: ok, criteria: [{ id: 'c1' }] }]))
  const r = spawnSync(process.execPath, [RUN, m, 'https://dazl.ai', DEPLOYED], { encoding: 'utf8' })
  assert.equal(r.status, 1); assert.match(r.stdout, /FAIL #2: criteria must be/); assert.doesNotMatch(r.stdout, /PASS/)
})

test('the coverage inventory lists the issues whose entry declares criteria', () => {
  const rep = inventory([{ number: 1 }, { number: 2 }], [{ issue: 1, check: 'a.sh', criteria: [{ id: 'c1', revision: 'r' }] }, { issue: 2, check: 'b.sh' }])
  assert.deepEqual(rep.criterionLinked, [1])
})

test('the report command: shadow exits 0 with what is missing; enforce exits 1 until ready', () => {
  const f = (n, v) => { const p = join(dir, n); writeFileSync(p, JSON.stringify(v)); return p }
  const i = f('i.json', issue), rc = f('rc.json', [receipt(c1)])
  const run = mode => spawnSync(process.execPath, [CLI, 'report', i, '--receipts', rc, '--deployed', DEPLOYED, '--mode', mode], { encoding: 'utf8' })
  const shadow = run('shadow'), enforce = run('enforce')
  assert.equal(shadow.status, 0); assert.equal(enforce.status, 1)
  const out = JSON.parse(shadow.stdout)
  assert.equal(out.status, 'partial'); assert.deepEqual(out.missing, ['c2']); assert.equal(out.wouldBlock, true)
})
