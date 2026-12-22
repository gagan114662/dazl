// Per-criterion proof receipts (DAZL-147 part 3): a criterion is verified only by a receipt for its current words, on
// production, at the revision the site served, after the last reopen, from a source GitHub vouches for. Fixtures mirror the
// real manifest shape and a checklist issue body; no tenant data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inventory } from '../../ops/acceptance/coverage.mjs'
import {
  criteriaFromBody, criterionRevision, validCriteria, reportIssue, prepareClose, receiptsFromComments, receiptsFromRunLog, loadRun, buildReport, draftProblem, lastReopened,
  renderReceiptComment, buildScriptedReceipt, observeRevision, rejections, receiptsFor,
} from '../../ops/acceptance/receipts.mjs'

const RUN = new URL('../../ops/acceptance/run-batch.mjs', import.meta.url).pathname
const CLI = new URL('../../ops/acceptance/receipts.mjs', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'rcpt-'))
const DEPLOYED = 'a'.repeat(40), OLD = 'b'.repeat(40), MAIN = 'c'.repeat(40)
const body = '## Remaining\n- [ ] Dates on lead cards follow the buyer locale\n  and keep the original day\n- [x] Contacts keep their country prefix\n\nnot a criterion'
const issue = { number: 2250, body }
const [c1, c2] = criteriaFromBody(body)
const receipt = (c, over = {}) => ({
  receipt: 1, issue: 2250, criterion: { id: c.id, revision: c.revision },
  check: { kind: 'scripted', id: 'ops/acceptance/checks/localized-event-dates-2250.sh', digest: 'd'.repeat(64) },
  environment: { kind: 'prod', host: 'dazl.ai' }, revision: DEPLOYED, observedAt: '2026-12-22T15:03:30.000Z', result: 'pass',
  scope: 'complete', postedAt: '2026-12-22T15:05:00.000Z', evidence: { runId: '99', runUrl: 'https://github.com/o/r/actions/runs/99' }, ...over,
})
const ctx = { issue: 2250, criteria: [c1, c2], deployed: DEPLOYED, onMain: new Set([MAIN]), noDeploy: false, lastReopenedAt: null }
const rep = (receipts, over = {}) => reportIssue({ issue, receipts, deployed: DEPLOYED, lastReopenedAt: null, ...over })
const EVIDENCE = 'Checked the localized dates on dazl.ai and they matched the posting day for each employer listing.'
const write = (name, value) => { const p = join(dir, name); writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value)); return p }

// A site that serves /api/health with a commit, on an ephemeral local port; callers use async spawn so it can answer.
const health = async (commit, fn) => {
  const srv = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ commit })) })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  try { return await fn(`http://127.0.0.1:${srv.address().port}`) } finally { srv.close() }
}
const run = (file, args, env = {}) => new Promise(resolve => {
  const p = spawn(process.execPath, [file, ...args], { env: { ...process.env, ...env } })
  let stdout = ''; p.stdout.on('data', d => { stdout += d }); p.stderr.on('data', () => {})
  p.on('close', status => resolve({ status, stdout }))
})

test('criteria are the issue\'s own checklist items with their complete text: nested and lazy lines join, hidden examples do not count', () => {
  assert.deepEqual(criteriaFromBody(body).map(c => c.text), ['Dates on lead cards follow the buyer locale and keep the original day', 'Contacts keep their country prefix'])
  const noisy = '- [ ] real\n```\n- [ ] fenced example\n```\n> - [ ] quoted example\n<!-- - [ ] hidden example -->\n- [ ] second'
  assert.deepEqual(criteriaFromBody(noisy).map(c => c.text), ['real', 'second'])
  const nested = '- [ ] Totals show\n    - in USD\n    - and the local currency\nlazy line\n\n- [ ] next\n## Heading\nnot part'
  assert.deepEqual(criteriaFromBody(nested).map(c => c.text), ['Totals show - in USD - and the local currency lazy line', 'next'])
  assert.notEqual(criteriaFromBody(nested)[0].revision, criteriaFromBody(nested.replace('local currency', 'euro'))[0].revision)
})

test('a criterion revision follows its words (case and literals included); a reflow or a ticked box does not change it', () => {
  assert.notEqual(criterionRevision('Show the USD total'), criterionRevision('show the usd total'))
  assert.equal(criterionRevision('One  thing'), criterionRevision('One thing'))
  assert.equal(criteriaFromBody('- [ ] One thing')[0].revision, criteriaFromBody('- [x] One thing')[0].revision)
  assert.notEqual(criteriaFromBody('- [ ] one')[0].revision, criteriaFromBody('- [ ] two')[0].revision)
})

test('one validator decides what a manifest criteria list is', () => {
  const ok = [{ id: 'c1', revision: '0123456789ab' }, { id: 'c2', revision: 'ba9876543210', complete: true }]
  assert.equal(validCriteria(ok), true)
  for (const bad of [[], 'c1', [{ id: 'c1' }], [{ id: 'x', revision: '0123456789ab' }], [{ id: 'c1', revision: 'short' }], [{ id: ['c1'], revision: '0123456789ab' }], [{ id: 'c1', revision: ['0123456789ab'] }], [ok[0], ok[0]], [{ ...ok[0], complete: 'yes' }]]) assert.equal(validCriteria(bad), false)
})

test('a complete prod receipt at the served revision verifies its criterion; one of two is partial, none is blocked', () => {
  assert.deepEqual(rejections(receipt(c1), ctx), [])
  const partial = rep([receipt(c1)])
  assert.equal(partial.status, 'partial'); assert.deepEqual(partial.missing, ['c2'])
  assert.equal(rep([receipt(c1), receipt(c2)]).status, 'ready')
  assert.equal(rep([]).status, 'blocked')
  assert.equal(reportIssue({ issue: { number: 1, body: 'no list' }, receipts: [], lastReopenedAt: null }).status, 'blocked')
})

test('each bad receipt is rejected for its own named reason', () => {
  const reopened = '2026-12-21T00:00:00.000Z'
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
    assert.ok(rejections(r, { ...ctx, lastReopenedAt: reopened }).some(x => x.startsWith(reason)), reason)
    assert.equal(rep([r], { lastReopenedAt: reopened }).rows[0].state, 'missing', reason)
  }
})

test('an unread, missing or malformed reopen history verifies nothing, so a pre-reopen receipt cannot slip through', () => {
  for (const unread of [undefined, 'not a date']) {
    assert.ok(rejections(receipt(c1), { ...ctx, lastReopenedAt: unread }).some(x => x.startsWith('unread')))
    assert.equal(rep([receipt(c1), receipt(c2)], { lastReopenedAt: unread }).status, 'blocked')
  }
  assert.equal(lastReopened([{ event: 'closed', created_at: '2026-12-19T00:00:00Z' }, { event: 'reopened', created_at: '2026-12-20T00:00:00Z' }, { event: 'reopened', created_at: '2026-12-21T00:00:00Z' }]), '2026-12-21T00:00:00Z')
  for (const bad of [[null], ['x'], [{ created_at: '2026-12-20T00:00:00Z' }], [{ event: 'closed' }], [{ event: 'closed', created_at: 'x' }], [{ event: 'closed', created_at: '2026-12-19T00:00:00Z' }, 7]]) assert.equal(lastReopened(bad), undefined, JSON.stringify(bad))
  assert.equal(lastReopened([{ event: 'closed', created_at: '2026-12-20T00:00:00Z' }]), null)
  assert.equal(lastReopened([{ event: 'reopened', created_at: 'garbage' }]), undefined)
  assert.equal(lastReopened(undefined), undefined)
})

test('a good receipt still counts beside rejected ones, and rejected ones are listed under the criterion', () => {
  const r = rep([receipt(c1, { revision: OLD }), receipt(c1)])
  assert.equal(r.rows[0].state, 'verified'); assert.equal(r.rows[0].rejected.length, 1)
})

test('a no-deploy issue verifies on a repo receipt at the main commit, never on a prod one', () => {
  const repo = receipt(c1, { environment: { kind: 'repo', host: '' }, revision: MAIN })
  const one = { number: 2250, body: '- [ ] ' + c1.text }
  const go = over => reportIssue({ issue: one, labels: ['no-deploy'], receipts: [repo], onMain: new Set([MAIN]), lastReopenedAt: null, ...over })
  assert.equal(go().status, 'ready')
  assert.equal(go({ onMain: new Set() }).status, 'blocked')
  assert.ok(rejections(repo, ctx).some(x => x.startsWith('wrong environment')))
  assert.ok(rejections(receipt(c1), { ...ctx, noDeploy: true }).some(x => x.startsWith('wrong environment')))
})

test('reviewer receipts from comments: a maintainer\'s own line counts; quoted, fenced, commented, stranger or scripted copies do not', () => {
  const r = receipt(c1, { check: { kind: 'reviewer', id: 'reviewer:rev' }, evidence: { reviewer: 'rev', url: 'https://github.com/o/r/issues/1#issuecomment-1' } })
  const line = renderReceiptComment(r)
  const c = (text, assoc = 'MEMBER', login = 'rev') => ({ body: text, author_association: assoc, user: { login }, created_at: '2026-12-22T15:06:00Z' })
  assert.equal(receiptsFromComments([c(line)]).length, 1)
  assert.equal(receiptsFromComments([c(line)])[0].postedAt, '2026-12-22T15:06:00Z')
  for (const copy of [`> ${line}`, '```\n' + line + '\n```', `<!-- ${line} -->`, `see \`${line}\``, `    ${line}`]) assert.equal(receiptsFromComments([c(copy)]).length, 0, copy)
  assert.equal(receiptsFromComments([c(line, 'NONE')]).length, 0)
  assert.equal(receiptsFromComments([c(line, 'MEMBER', 'someone-else')]).length, 0)
  // a scripted receipt has one source, the deploy run's log; a maintainer pasting one into a comment does not count
  assert.equal(receiptsFromComments([c(renderReceiptComment(receipt(c1)))]).length, 0)
  assert.deepEqual(rejections(receiptsFromComments([c(line)])[0], ctx), [])
  assert.ok(rejections({ ...r, evidence: { reviewer: 'rev', url: 'http://elsewhere.test/x' } }, ctx).some(x => x.startsWith('incomplete')))
})

const realRun = { id: 99, html_url: 'https://github.com/o/r/actions/runs/99', status: 'completed', path: '.github/workflows/prod-deploy.yml', updated_at: '2026-12-22T15:10:00Z', run_attempt: 1 }
// the acceptance step's own record in the jobs API: GitHub stamps every line it printed inside this window
const ACC = { name: 'Scripted acceptance (PASS for complete issue checks)', conclusion: 'success', started_at: '2026-12-22T15:03:00Z', completed_at: '2026-12-22T15:04:00Z' }
const at = (line, t = '15:03:45.9Z') => `2026-12-22T${t} ${line}`
// the log of the deploy job as GitHub records it: the acceptance step's header, then the lines it printed
const step = (...lines) => ['2026-12-22T15:03:00.0Z ##[group]Run node ops/acceptance/run-batch.mjs "$MANIFEST" https://dazl.ai "$SHA"', '2026-12-22T15:03:00.0Z ##[endgroup]', ...lines.flatMap(l => l.split('\n')).map(l => at(l))].join('\n')
test('runner receipts count only when read from the acceptance step of a finished production deploy run, naming that run', () => {
  const line = r => renderReceiptComment(r)
  const log = step(line(receipt(c1)), 'noise', line(receipt(c2))).replace(/\n/g, '\r\n')
  assert.equal(receiptsFromRunLog(log, realRun, ACC).accepted.length, 2)
  assert.equal(receiptsFromRunLog(log, realRun, ACC).accepted[0].postedAt, '2026-12-22T15:03:45.9Z')   // the line's own GitHub time, not the run's finish
  const other = receiptsFromRunLog(step(line(receipt(c1, { evidence: { runId: '98', runUrl: 'https://github.com/o/r/actions/runs/98' } }))), realRun, ACC)
  assert.equal(other.accepted.length, 0); assert.equal(other.unverified.length, 1)
  assert.equal(receiptsFromRunLog(step('no receipts printed here'), realRun, ACC).accepted.length, 0)
  assert.equal(receiptsFromRunLog(step(`echo "${line(receipt(c1))}"`), realRun, ACC).accepted.length, 0)
  // the same line printed by another step (its own header), after the acceptance step's recorded time, before it, or without GitHub's stamp
  const other2 = ['2026-12-22T15:03:00.0Z ##[group]Run echo hello', '2026-12-22T15:03:00.0Z ##[endgroup]', at(line(receipt(c1)))].join('\n')
  assert.equal(receiptsFromRunLog(other2, realRun, ACC).accepted.length, 0)
  const later = step('x') + '\n' + at(line(receipt(c1)), '15:05:10.0Z'), earlier = at(line(receipt(c1)), '15:02:10.0Z') + '\n' + step('x')
  assert.equal(receiptsFromRunLog(later, realRun, ACC).accepted.length, 0)
  assert.equal(receiptsFromRunLog(earlier, realRun, ACC).accepted.length, 0)
  assert.equal(receiptsFromRunLog(step('x') + '\n' + line(receipt(c1)), realRun, ACC).accepted.length, 0)
  assert.equal(receiptsFromRunLog(line(receipt(c1)), realRun, ACC).accepted.length, 0)
  // an observation claimed after its own log line, or before the step began, contradicts the record
  for (const observedAt of ['2026-12-22T15:03:50.000Z', '2026-12-22T15:02:59.000Z']) {
    const bad = receiptsFromRunLog(step(line(receipt(c1, { observedAt }))), realRun, ACC)
    assert.equal(bad.accepted.length, 0); assert.equal(bad.unverified.length, 1)
  }
  // a run whose acceptance step was never recorded, or recorded without times, has no step to read
  for (const bad of [null, {}, { ...ACC, started_at: undefined }]) assert.equal(receiptsFromRunLog(step(line(receipt(c1))), realRun, bad).accepted.length, 0)
  for (const run of [null, { ...realRun, status: 'in_progress' }, { ...realRun, path: '.github/workflows/other.yml' }, { ...realRun, updated_at: undefined }]) {
    assert.equal(receiptsFromRunLog(step(line(receipt(c1))), run, ACC).accepted.length, 0)
  }
})

test('the step window is read at the API\'s whole-second precision: a line in the step\'s last second counts, the next second\'s does not', () => {
  const line = renderReceiptComment(receipt(c1, { observedAt: '2026-12-22T15:03:59.100Z' }))
  const printedAt = t => ['2026-12-22T15:03:00.0Z ##[group]Run node ops/acceptance/run-batch.mjs "$MANIFEST"', '2026-12-22T15:03:00.0Z ##[endgroup]', `${t} ${line}`].join('\n')
  assert.equal(receiptsFromRunLog(printedAt('2026-12-22T15:04:00.7Z'), realRun, ACC).accepted.length, 1)
  assert.equal(receiptsFromRunLog(printedAt('2026-12-22T15:04:01.2Z'), realRun, ACC).accepted.length, 0)   // the neighbouring step's second
  // another recorded step starting in the same last second: its lines are indistinguishable by time, so that second is refused
  const shared = { ...ACC, sharedLastSecond: true }
  assert.equal(receiptsFromRunLog(printedAt('2026-12-22T15:04:00.7Z'), realRun, shared).accepted.length, 0)
  assert.equal(receiptsFromRunLog(printedAt('2026-12-22T15:03:59.9Z'), realRun, shared).accepted.length, 1)
})

test('loadRun reads the deploy job of the run\'s own attempt, as GitHub documents it, and its acceptance step', () => {
  const jobs = [{ id: 1, name: 'other', run_id: 99, steps: [ACC] }, { id: 3, name: 'deploy', run_id: 99, steps: [{ ...ACC, name: 'Deploy' }] }]
  const gh = (list, attempt = 1) => p => /runs\/99$/.test(p) ? JSON.stringify({ ...realRun, run_attempt: attempt }) : /\/attempts\/\d+\/jobs$/.test(p) ? JSON.stringify({ jobs: p.includes(`/attempts/${attempt}/`) ? list : [] }) : `log of ${p}`
  assert.equal(loadRun('o/r', 99, gh(jobs)).step, null)
  const got = loadRun('o/r', 99, gh([jobs[0], { id: 4, name: 'deploy', run_id: 99, steps: [ACC] }], 2))
  assert.deepEqual([got.step, got.log], [ACC, 'log of repos/o/r/actions/jobs/4/logs'])
  assert.equal(loadRun('o/r', 99, gh([{ id: 5, name: 'deploy', run_id: 98, steps: [ACC] }])).step, null)
  // a following step recorded as starting in the acceptance step's last second is flagged
  const next = { name: 'Post job cleanup', conclusion: 'success', started_at: ACC.completed_at, completed_at: ACC.completed_at }
  assert.equal(loadRun('o/r', 99, gh([{ id: 6, name: 'deploy', run_id: 99, steps: [ACC, next] }])).step.sharedLastSecond, true)
  assert.equal(loadRun('o/r', 99, gh([{ id: 6, name: 'deploy', run_id: 99, steps: [ACC, { ...next, started_at: '2026-12-22T15:04:01Z' }] }])).step.sharedLastSecond, undefined)
})

test('the served commit is read from /api/health and nothing else is believed', async () => {
  const fetchOf = (status, json) => async () => ({ ok: status === 200, json: async () => json })
  assert.equal(await observeRevision('https://dazl.ai', fetchOf(200, { commit: DEPLOYED })), DEPLOYED)
  assert.equal(await observeRevision('https://dazl.ai', fetchOf(200, { commit: 'abc1234' })), null)
  assert.equal(await observeRevision('https://dazl.ai', fetchOf(500, {})), null)
  assert.equal(await observeRevision('https://dazl.ai', async () => { throw new Error('down') }), null)
})

test('a runner-built prod receipt for a whole criterion reaches ready; a supporting one does not', async () => {
  const revision = await observeRevision('https://dazl.ai', async () => ({ ok: true, json: async () => ({ commit: DEPLOYED }) }))
  const mk = (c, complete) => ({ postedAt: '2026-12-22T15:05:00.000Z', ...buildScriptedReceipt({ issue: 2250, criterion: c, check: 'ops/acceptance/checks/x.sh', checkDigest: 'd'.repeat(64), baseUrl: 'https://dazl.ai', revision, complete, observedAt: '2026-12-22T15:00:00.000Z', runId: '99', runUrl: 'https://github.com/o/r/actions/runs/99' }) })
  assert.equal(rep([mk(c1, true), mk(c2, true)]).status, 'ready')
  const half = rep([mk(c1, true), mk(c2, false)])
  assert.equal(half.status, 'partial'); assert.deepEqual(half.missing, ['c2'])
  assert.equal(rep([mk(c1, false), mk(c2, false)]).status, 'blocked')
})

test('close preparation releases the caller\'s draft only when ready, in enforce mode, and when it names the verified commit', () => {
  const partial = rep([receipt(c1)]), ready = rep([receipt(c1), receipt(c2)])
  const draft = `Live check (prod ${DEPLOYED.slice(0, 8)}): PASS\n${EVIDENCE}`
  const shadow = prepareClose({ report: partial, draft })
  assert.deepEqual([shadow.mode, shadow.draft, shadow.status, shadow.missing, shadow.wouldBlock], ['shadow', draft, 'partial', ['c2'], true])
  assert.equal(prepareClose({ report: partial, draft, mode: 'enforce' }).draft, null)
  assert.equal(prepareClose({ report: ready, draft, mode: 'enforce' }).draft, draft)
  assert.throws(() => prepareClose({ report: ready, draft, mode: 'x' }))
  for (const bad of [draft.replace(DEPLOYED.slice(0, 8), OLD.slice(0, 8)), 'the existing close comment', draft.replace('Live check (prod', 'Repo check (commit')]) {
    const held = prepareClose({ report: ready, draft: bad, mode: 'enforce' })
    assert.equal(held.draft, null); assert.ok(held.draftProblem, bad)
  }
  assert.equal(draftProblem(`Repo check (commit ${MAIN.slice(0, 10)}): PASS\n${EVIDENCE}`, { noDeploy: true, revision: MAIN }), null)
  assert.ok(draftProblem(`Live check (prod ${MAIN.slice(0, 10)}): PASS\n${EVIDENCE}`, { noDeploy: true, revision: MAIN }))
  // the real close gate refuses a bare PASS line, a placeholder commit and quoted copies, so the draft is not "ready to post"
  for (const bad of [`Live check (prod ${DEPLOYED.slice(0, 8)}): PASS`, `Live check (prod 1a2b3c4d): PASS\n${EVIDENCE}`, `> Live check (prod ${DEPLOYED.slice(0, 8)}): PASS\n${EVIDENCE}`]) {
    assert.match(draftProblem(bad, { noDeploy: false, revision: DEPLOYED }), /real close gate/, bad)
  }
})

test('run-batch: a batch with a passing, a failing and a legacy entry keeps its verdict and prints receipts only for the passing declared one', async () => {
  const ok = write('ok.sh', 'echo fine\n'), bad = write('bad.sh', 'echo "FAIL: nope"; exit 1\n')
  const m = write('m.json', [
    { issue: 2250, check: ok, evidenceOnly: true, criteria: [{ id: 'c1', revision: c1.revision, complete: true }, { id: 'c2', revision: c2.revision }] },
    { issue: 3, check: bad, criteria: [{ id: 'c1', revision: c1.revision }] },
    { issue: 4, check: ok },
  ])
  await health(DEPLOYED, async base => {
    const r = await run(RUN, [m, base, DEPLOYED, '--receipts-out', '-'], { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7' })
    assert.equal(r.status, 1)
    // a loopback service is staging: it never prints the line issues close on, and says so
    assert.match(r.stdout, /Staging check \(a{40}\): ok #2250/)
    assert.match(r.stdout, /Staging check \(a{40}\): ok #4/)
    assert.doesNotMatch(r.stdout, /prod a{40}/)
    assert.match(r.stdout, /FAIL #3/)
    const L = live(Date.now())
    const got = receiptsFromRunLog(L.step(r.stdout), { ...realRun, id: 7, html_url: 'https://github.com/o/r/actions/runs/7' }, L.acc).accepted
    assert.deepEqual(got.map(x => [x.issue, x.criterion.id, x.scope, x.environment.kind, x.revision, x.evidence.runUrl]),
      [[2250, 'c1', 'complete', 'staging', DEPLOYED, 'https://github.com/o/r/actions/runs/7'], [2250, 'c2', 'supporting', 'staging', DEPLOYED, 'https://github.com/o/r/actions/runs/7']])
  })
})

test('run-batch: a site serving a different commit than the one the check was given yields no receipt and the same verdict', async () => {
  const ok = write('ok2.sh', 'echo fine\n')
  const m = write('m3.json', [{ issue: 2250, check: ok, criteria: [{ id: 'c1', revision: c1.revision }] }])
  await health(OLD, async base => {
    const r = await run(RUN, [m, base, DEPLOYED, '--receipts-out', '-'])
    assert.equal(r.status, 0); assert.match(r.stdout, /Staging check \(a{40}\): ok #2250/); assert.match(r.stdout, /no receipts/); assert.doesNotMatch(r.stdout, /Proof receipt/)
  })
})

test('run-batch: an unreadable site or an unwritable receipts file never changes the verdict', async () => {
  const ok = write('ok3.sh', 'echo fine\n')
  const m = write('m4.json', [{ issue: 2250, check: ok, criteria: [{ id: 'c1', revision: c1.revision }] }])
  const down = await run(RUN, [m, 'http://127.0.0.1:1', DEPLOYED, '--receipts-out', '-'])
  assert.equal(down.status, 0); assert.match(down.stdout, /Staging check \(a{40}\): ok #2250/); assert.match(down.stdout, /no receipts/); assert.doesNotMatch(down.stdout, /Proof receipt/)
  // a check that removes itself makes the digest read fail after it passed
  const gone = write('gone.sh', 'rm -- "$0"; echo fine\n')
  const mg = write('m6.json', [{ issue: 2250, check: gone, criteria: [{ id: 'c1', revision: c1.revision }] }])
  await health(DEPLOYED, async base => {
    const g = await run(RUN, [mg, base, DEPLOYED, '--receipts-out', '-'])
    assert.equal(g.status, 0); assert.match(g.stdout, /Staging check \(a{40}\): ok #2250/); assert.match(g.stdout, /no receipts/)
    const r = await run(RUN, [m, base, DEPLOYED, '--receipts-out', join(dir, 'missing-dir', 'r.json')])
    assert.equal(r.status, 0); assert.match(r.stdout, /Staging check \(a{40}\): ok #2250/); assert.match(r.stdout, /receipts not written/)
  })
})

test('run-batch does nothing about receipts unless --receipts-out is set: it never contacts the site', async () => {
  const ok = write('ok5.sh', 'echo fine\n')
  const m = write('m7.json', [{ issue: 2250, check: ok, criteria: [{ id: 'c1', revision: c1.revision }] }])
  let hits = 0
  const srv = createServer((req, res) => { hits++; res.end('{}') })
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  try {
    const r = await run(RUN, [m, `http://127.0.0.1:${srv.address().port}`, DEPLOYED])
    assert.equal(r.status, 0); assert.match(r.stdout, /Staging check \(a{40}\): ok #2250/); assert.doesNotMatch(r.stdout, /receipt/)
    assert.equal(hits, 0)
  } finally { srv.close() }
})

test('run-batch: receipt collection stays inside its time budget when the site hangs, and the verdict does not change', async () => {
  const ok = write('ok6.sh', 'echo fine\n')
  const m = write('m8.json', [1, 2, 3].map(issue => ({ issue, check: ok, criteria: [{ id: 'c1', revision: c1.revision }] })))
  const srv = createServer(() => {})
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  try {
    const t = Date.now()
    const r = await run(RUN, [m, `http://127.0.0.1:${srv.address().port}`, DEPLOYED, '--receipts-out', '-', '--receipts-budget-ms', '600'])
    assert.ok(Date.now() - t < 4000, `took ${Date.now() - t} ms`)
    assert.equal(r.status, 0); assert.equal((r.stdout.match(/Staging check \(a{40}\): ok #\d/g) ?? []).length, 3)
    assert.match(r.stdout, /no receipts/); assert.doesNotMatch(r.stdout, /Proof receipt/)
  } finally { srv.closeAllConnections?.(); srv.close() }
})

test('run-batch refuses a malformed criteria list before running any check', () => {
  // the first entry is valid; it must not even start: its script leaves a marker only if it ran
  const marker = join(dir, 'ran-before-validation')
  const first = write('first.sh', `touch ${marker}\necho fine\n`)
  for (const criteria of [[{ id: 'c1' }], [{ id: 'x', revision: '0123456789ab' }], [{ id: ['c1'], revision: '0123456789ab' }], []]) {
    const m = write('m5.json', [{ issue: 1, check: first }, { issue: 2, check: first, criteria }])
    const r = spawnSync(process.execPath, [RUN, m, 'http://127.0.0.1:1', DEPLOYED], { encoding: 'utf8' })
    assert.equal(r.status, 1); assert.match(r.stdout, /FAIL #2: criteria must be/); assert.doesNotMatch(r.stdout, /Staging check|PASS/)
    assert.equal(existsSync(marker), false, 'the first check ran before the manifest was validated')
  }
})

test('the coverage inventory lists valid criterion links and refuses what the runner refuses', () => {
  const link = [{ id: 'c1', revision: '0123456789ab' }]
  assert.deepEqual(inventory([{ number: 1 }, { number: 2 }], [{ issue: 1, check: 'a.sh', criteria: link }, { issue: 2, check: 'b.sh' }]).criterionLinked, [1])
  for (const criteria of [[], [{ id: 'c1' }], 'c1', [{ id: ['c1'], revision: '0123456789ab' }]]) assert.throws(() => inventory([{ number: 1 }], [{ issue: 1, check: 'a.sh', criteria }]), /Invalid check entry/)
})

// A GitHub stand-in at the `gh api` boundary: the issue, its events and comments, and deploy runs with their job logs.
const github = ({ events = [], comments = [], logs = {}, labels = [], compare = 'ahead' } = {}) => path => {
  const base = 'repos/o/r/'
  if (path === `${base}issues/2250`) return JSON.stringify({ number: 2250, body, labels })
  if (path === `${base}issues/2250/events`) return JSON.stringify(events)
  if (path === `${base}issues/2250/comments`) return JSON.stringify(comments)
  const run = /actions\/runs\/(\d+)$/.exec(path)
  if (run) return JSON.stringify({ ...realRun, id: Number(run[1]), html_url: `https://github.com/o/r/actions/runs/${run[1]}` })
  const jobs = /actions\/runs\/(\d+)\/attempts\/1\/jobs$/.exec(path)
  if (jobs) return JSON.stringify({ jobs: [{ id: Number(jobs[1]) * 10, name: 'deploy', run_id: Number(jobs[1]), steps: [ACC] }] })
  const log = /actions\/jobs\/(\d+)\/logs$/.exec(path)
  if (log) return step(logs[Number(log[1]) / 10] ?? '')
  if (/\/compare\/[0-9a-f]{40}\.\.\.main$/.test(path)) return JSON.stringify({ status: compare })
  throw new Error(`unexpected ${path}`)
}
const runLine = (c, id) => `${renderReceiptComment(receipt(c, { evidence: { runId: String(id), runUrl: `https://github.com/o/r/actions/runs/${id}` } }))}`
const observe = commit => async () => commit

test('the report fetches everything from its sources, binds the verdict to them, and combines receipts from several runs', async () => {
  const gh = github({ logs: { 99: runLine(c1, 99), 100: runLine(c2, 100) } })
  const one = await buildReport({ repo: 'o/r', number: 2250, runIds: [99], health: 'https://dazl.ai' }, { ghApi: gh, observe: observe(DEPLOYED) })
  assert.equal(one.out.status, 'partial'); assert.deepEqual(one.out.missing, ['c2'])
  assert.deepEqual([one.out.rows[0].revision, one.out.rows[0].receipt.revision, one.out.rows[0].receipt.environment.kind], [c1.revision, DEPLOYED, 'prod'])
  assert.deepEqual(one.out.sources, { issue: 'o/r#2250', reopen: { events: 0, cutoff: null }, deployed: { site: 'https://dazl.ai', commit: DEPLOYED }, onMain: [], runs: [{ id: 99, url: realRun.html_url, verified: true, receipts: 1 }] })
  const both = await buildReport({ repo: 'o/r', number: 2250, runIds: [99, 100], health: 'https://dazl.ai' }, { ghApi: gh, observe: observe(DEPLOYED) })
  assert.equal(both.out.status, 'ready'); assert.equal(both.out.sources.runs.length, 2)
  const swapped = await buildReport({ repo: 'o/r', number: 2250, runIds: [99], health: 'https://dazl.ai' }, { ghApi: github({ logs: { 99: runLine(c1, 98) } }), observe: observe(DEPLOYED) })
  assert.equal(swapped.out.status, 'blocked'); assert.equal(swapped.out.unverified, 1)
})

test('the report binds the reopen cutoff to the issue\'s GitHub events, and unread history verifies nothing', async () => {
  const logs = { 99: runLine(c1, 99) + '\n' + runLine(c2, 99) }
  const go = (extra, ghApi) => buildReport({ repo: 'o/r', number: 2250, runIds: [99], health: 'https://dazl.ai' }, { ghApi: ghApi ?? github({ logs, ...extra }), observe: observe(DEPLOYED) })
  assert.equal((await go({})).out.status, 'ready')
  const reopened = await go({ events: [{ event: 'reopened', created_at: '2026-12-22T16:00:00Z' }] })
  assert.equal(reopened.out.status, 'blocked'); assert.equal(reopened.out.sources.reopen.cutoff, '2026-12-22T16:00:00Z')
  const gh = github({ logs }); const broken = p => { if (/events$/.test(p)) throw new Error('rate limited'); return gh(p) }
  const unread = await go({}, broken)
  assert.equal(unread.out.status, 'blocked'); assert.equal(unread.out.sources.reopen, 'unread')
  await assert.rejects(buildReport({ repo: 'o/r', number: 1, runIds: [], health: null }, { ghApi: github() }), /unexpected|not an issue/)
})

test('a deploy run that is unreadable fails the report loudly instead of verifying nothing quietly', () => {
  assert.throws(() => loadRun('o/r', 99, () => { throw new Error('gh api failed') }), /gh api failed/)
  assert.throws(() => loadRun('o/r', 99, p => /runs\/99$/.test(p) ? JSON.stringify({ id: 5 }) : '{}'), /another run/)
})

test('a maintainer\'s reviewer receipt comment counts in the same report; enforce releases the real draft only when verified', async () => {
  const rev = c => ({ body: renderReceiptComment(receipt(c, { check: { kind: 'reviewer', id: 'reviewer:rev' }, evidence: { reviewer: 'rev', url: 'https://github.com/o/r/issues/2250#issuecomment-1' } })), author_association: 'MEMBER', user: { login: 'rev' }, created_at: '2026-12-22T15:06:00Z' })
  const draft = `Live check (prod ${DEPLOYED.slice(0, 8)}): PASS\n${EVIDENCE}`
  const opts = (comments, extra = {}) => [{ repo: 'o/r', number: 2250, runIds: [], health: 'https://dazl.ai', mode: 'enforce', draft, ...extra }, { ghApi: github({ comments }), observe: observe(DEPLOYED) }]
  const held = await buildReport(...opts([rev(c1)]))
  assert.equal(held.code, 1); assert.equal(held.out.draft, null)
  const done = await buildReport(...opts([rev(c1), rev(c2)]))
  assert.equal(done.code, 0); assert.equal(done.out.draft, draft)
  const wrong = await buildReport(...opts([rev(c1), rev(c2)], { draft: draft.replace(DEPLOYED.slice(0, 8), OLD.slice(0, 8)) }))
  assert.equal(wrong.code, 1); assert.match(wrong.out.draftProblem, /not the verified/)
  const shadow = await buildReport(...opts([rev(c1)], { mode: 'shadow' }))
  assert.equal(shadow.code, 0); assert.equal(shadow.out.draft, undefined)
})

test('a no-deploy issue verifies on main only when GitHub says the revision is on main, and its draft must name it', async () => {
  const comment = { body: renderReceiptComment(receipt(c1, { environment: { kind: 'repo', host: '' }, revision: MAIN, check: { kind: 'reviewer', id: 'reviewer:rev' }, evidence: { reviewer: 'rev', url: 'https://github.com/o/r/pull/1' } })), author_association: 'OWNER', user: { login: 'rev' }, created_at: '2026-12-22T15:06:00Z' }
  const gh = compare => path => path === 'repos/o/r/issues/2250' ? JSON.stringify({ number: 2250, body: '- [ ] ' + c1.text, labels: [{ name: 'no-deploy' }] }) : path.endsWith('/events') ? '[]' : path.endsWith('/comments') ? JSON.stringify([comment]) : path === `repos/o/r/compare/${MAIN}...main` ? JSON.stringify({ status: compare }) : (() => { throw new Error(`unexpected ${path}`) })()
  const draft = `Repo check (commit ${MAIN.slice(0, 10)}): PASS\n${EVIDENCE}`
  const go = (compare, d = draft) => buildReport({ repo: 'o/r', number: 2250, mode: 'enforce', draft: d }, { ghApi: gh(compare) })
  for (const status of ['identical', 'ahead']) { const r = await go(status); assert.equal(r.code, 0, status); assert.equal(r.out.draft, draft) }
  for (const status of ['diverged', 'behind']) assert.equal((await go(status)).code, 1, status)
  const named = await go('ahead', draft.replace(MAIN.slice(0, 10), OLD.slice(0, 10)))
  assert.equal(named.code, 1); assert.match(named.out.draftProblem, /not the verified/)
  await assert.doesNotReject(buildReport({ repo: 'o/r', number: 2250 }, { ghApi: (p => p.includes('/compare/') ? (() => { throw new Error('compare failed') })() : gh('ahead')(p)) }))
})

test('a reviewer comment posted before the last reopen, or an unreadable events history, never verifies', async () => {
  const rev = at => ({ body: renderReceiptComment(receipt(c1, { check: { kind: 'reviewer', id: 'reviewer:rev' }, observedAt: '2026-12-22T15:00:00.000Z', evidence: { reviewer: 'rev', url: 'https://github.com/o/r/issues/2250#issuecomment-1' } })), author_association: 'MEMBER', user: { login: 'rev' }, created_at: at })
  const go = (events, at) => buildReport({ repo: 'o/r', number: 2250, health: 'https://dazl.ai' }, { ghApi: github({ events, comments: [rev(at)] }), observe: observe(DEPLOYED) })
  const reopened = [{ event: 'reopened', created_at: '2026-12-22T16:00:00Z' }]
  assert.equal((await go(reopened, '2026-12-22T15:06:00Z')).out.rows[0].state, 'missing')
  assert.ok((await go(reopened, '2026-12-22T16:30:00Z')).out.rows[0].rejected[0].reasons.some(x => x.startsWith('pre-reopen')))   // posted after the reopen, but the check was observed before it
  assert.equal((await go([{ event: 'closed' }], '2026-12-22T15:06:00Z')).out.sources.reopen, 'unread')
  const missing = rev(undefined)
  assert.equal(receiptsFromComments([missing])[0].postedAt, undefined)
  assert.ok(rejections(receiptsFromComments([missing])[0], ctx).some(x => x.startsWith('incomplete: source time')))
})

test('production health is read only from the canonical origin, without redirects, and the check must see one release throughout', async () => {
  const served = (commit, extra = {}) => async (url, opts) => { served.calls.push([String(url), opts.redirect]); return { ok: true, redirected: false, json: async () => ({ commit }), ...extra } }
  served.calls = []
  assert.equal(await observeRevision('https://dazl.ai', served(DEPLOYED)), DEPLOYED)
  assert.deepEqual(served.calls[0], ['https://dazl.ai/api/health', 'error'])
  assert.equal(await observeRevision('https://dazl.ai', served(DEPLOYED, { redirected: true })), null)
  await assert.rejects(buildReport({ repo: 'o/r', number: 2250, health: 'https://staging.dazl.ai' }, { ghApi: github(), observe: observe(DEPLOYED) }), /--health must be https:\/\/dazl.ai/)
  await assert.rejects(buildReport({ repo: 'o/r', number: 2250, health: 'http://dazl.ai' }, { ghApi: github(), observe: observe(DEPLOYED) }), /--health must be/)
  const make = (before, after) => receiptsFor({ issue: 2250, check: 'ops/acceptance/checks/x.sh', checkDigest: 'd'.repeat(64), criteria: [{ id: 'c1', revision: c1.revision, complete: true }], evidenceOnly: true, base: 'https://dazl.ai', sha: DEPLOYED, before, after, observedAt: '2026-12-22T15:00:00.000Z', runId: '99', runUrl: realRun.html_url })
  assert.equal(make(DEPLOYED, DEPLOYED).length, 1)
  // the check ran against DEPLOYED: a site serving another commit at either read, or none, gives it no receipt
  for (const [b, a] of [[DEPLOYED, OLD], [OLD, DEPLOYED], [OLD, OLD], [null, DEPLOYED], [DEPLOYED, null]]) assert.equal(make(b, a).length, 0, `${b} ${a}`)
  const prod = base => receiptsFor({ issue: 2250, check: 'x.sh', checkDigest: 'd'.repeat(64), criteria: [{ id: 'c1', revision: c1.revision }], evidenceOnly: false, base, sha: DEPLOYED, before: DEPLOYED, after: DEPLOYED, observedAt: '2026-12-22T15:00:00.000Z' })[0].environment.kind
  assert.deepEqual(['https://dazl.ai', 'https://dazl.ai/', 'http://dazl.ai', 'https://dazl.ai:8443', 'https://dazl.ai.evil.test', 'https://staging.dazl.ai'].map(prod), ['prod', 'prod', 'staging', 'staging', 'staging', 'staging'])
})

test('runner to ready: a check that passes on production, observed before and after, printed by the acceptance step, read back from the run, verifies its criterion', async () => {
  const fetchPlan = async () => ({ ok: true, redirected: false, json: async () => ({ commit: DEPLOYED }) })
  const before = await observeRevision('https://dazl.ai', fetchPlan), after = await observeRevision('https://dazl.ai', fetchPlan)
  const made = receiptsFor({ issue: 2250, check: 'ops/acceptance/checks/x.sh', checkDigest: 'd'.repeat(64), criteria: [{ id: 'c1', revision: c1.revision, complete: true }, { id: 'c2', revision: c2.revision }], evidenceOnly: true, base: 'https://dazl.ai', sha: DEPLOYED, before, after, observedAt: '2026-12-22T15:03:30.000Z', runId: '99', runUrl: realRun.html_url })
  const logs = { 99: made.map(renderReceiptComment).join('\n') }
  const r = await buildReport({ repo: 'o/r', number: 2250, runIds: [99], health: 'https://dazl.ai' }, { ghApi: github({ logs }), observe: observe(DEPLOYED) })
  // only the criterion the entry marks complete verifies; the other stays supporting-only and is never relabelled (a synthetic example, not a historical one)
  assert.equal(r.out.status, 'partial'); assert.deepEqual(r.out.missing, ['c2'])
  assert.ok(r.out.rows[1].rejected[0].reasons.some(x => x.startsWith('supporting-only')))
  // the same receipts detached from the acceptance step, or from the wrong run, verify nothing
  const wrongStep = github({ logs: {} }); const other = p => /logs$/.test(p) ? ['2026-12-22T15:03:00.0Z ##[group]Run echo hi', '2026-12-22T15:03:00.0Z ##[endgroup]', ...logs[99].split('\n').map(l => at(l))].join('\n') : wrongStep(p)
  assert.equal((await buildReport({ repo: 'o/r', number: 2250, runIds: [99], health: 'https://dazl.ai' }, { ghApi: other, observe: observe(DEPLOYED) })).out.status, 'blocked')
  assert.equal((await buildReport({ repo: 'o/r', number: 2250, runIds: [100], health: 'https://dazl.ai' }, { ghApi: github({ logs: { 100: logs[99] } }), observe: observe(DEPLOYED) })).out.status, 'blocked')
})

test('criteria keep every literal of an item: inline code and HTML stay, nested tasks stay inside, quotes are not appended', () => {
  const b = '- [ ] Show <code>USD</code> and `EUR` totals\n  - [ ] nested task stays part of it\n> a quoted aside\n- [ ] next'
  assert.deepEqual(criteriaFromBody(b).map(c => c.text), ['Show <code>USD</code> and `EUR` totals - [ ] nested task stays part of it', 'next'])
  assert.notEqual(criteriaFromBody(b)[0].revision, criteriaFromBody(b.replace('`EUR`', '`GBP`'))[0].revision)
  assert.notEqual(criteriaFromBody(b)[0].revision, criteriaFromBody(b.replace('<code>USD</code>', '<code>CAD</code>'))[0].revision)
})

// Process-level stand-ins, outside the product code: a preload that serves the canonical production origin from a local
// health server, and a `gh` on PATH that answers from a fixture and records every call it gets.
const preload = write('preload.mjs', "const real = globalThis.fetch; globalThis.fetch = (u, o) => { const url = new URL(u); return url.origin === 'https://dazl.ai' ? real(process.env.HEALTH_STUB + url.pathname, o) : real(u, o) }\n")
const fakeBin = join(dir, 'bin'); mkdirSync(fakeBin, { recursive: true })
writeFileSync(join(fakeBin, 'gh'), "#!/usr/bin/env node\nimport { readFileSync, appendFileSync } from 'node:fs'\nconst path = process.argv[process.argv.length - 1]\nappendFileSync(process.env.CALLS, path + '\\n')\nconst fixture = JSON.parse(readFileSync(process.env.FIXTURE, 'utf8'))\nif (!(path in fixture)) { console.error('no such path'); process.exit(1) }\nprocess.stdout.write(typeof fixture[path] === 'string' ? fixture[path] : JSON.stringify(fixture[path]))\n", { mode: 0o755 })
let n = 0
const cli = (args, fixture, env = {}) => {
  const id = ++n, calls = join(dir, `calls${id}`)
  return run(CLI, args, { PATH: `${fakeBin}:${process.env.PATH}`, FIXTURE: write(`fixture${id}.json`, fixture), CALLS: calls, NODE_OPTIONS: `--import=${preload}`, ...env }).then(r => ({ ...r, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] }))
}
// A coherent clock for a process-level scenario: built from the moment its batch finished, so the step ends after the batch
// observed and prints after it, however slow the runner. GitHub records step times in whole seconds and stamps lines to the tenth.
const live = base => {
  const iso = ms => new Date(base + ms).toISOString(), whole = ms => iso(ms).replace(/\.\d+Z$/, 'Z')
  return {
    acc: { ...ACC, started_at: whole(-60_000), completed_at: whole(60_000) },
    step: (out, ms = 1_000) => [`${iso(-30_000)} ##[group]Run node ops/acceptance/run-batch.mjs "$MANIFEST" https://dazl.ai "$SHA"`, `${iso(-30_000)} ##[endgroup]`, ...out.split('\n').filter(Boolean).map(l => `${iso(ms)} ${l}`)].join('\n'),
  }
}
const fixtureFor = (log, acc, extra = {}) => ({
  'repos/o/r/issues/2250': { number: 2250, body, labels: [] }, 'repos/o/r/issues/2250/events': [], 'repos/o/r/issues/2250/comments': [],
  'repos/o/r/actions/runs/7': { ...realRun, id: 7, html_url: 'https://github.com/o/r/actions/runs/7' },
  'repos/o/r/actions/runs/7/attempts/1/jobs': { jobs: [{ id: 70, name: 'deploy', run_id: 7, steps: [acc] }] },
  'repos/o/r/actions/jobs/70/logs': log, ...extra,
})

test('real batch to captured step output to the report command: a whole-criterion check on production reaches ready, and a line outside the step does not', async () => {
  const ok = write('ok7.sh', 'echo fine\n')
  const m = write('m9.json', [{ issue: 2250, check: ok, criteria: [{ id: 'c1', revision: c1.revision }, { id: 'c2', revision: c2.revision }] }])
  await health(DEPLOYED, async stub => {
    const batch = await run(RUN, [m, 'https://dazl.ai', DEPLOYED, '--receipts-out', '-'], { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '7', NODE_OPTIONS: `--import=${preload}`, HEALTH_STUB: stub })
    const L = live(Date.now())
    assert.equal(batch.status, 0); assert.equal((batch.stdout.match(/^Proof receipt v1:/gm) ?? []).length, 2)
    const report = await cli(['report', '2250', '--repo', 'o/r', '--run-id', '7', '--health', 'https://dazl.ai'], fixtureFor(L.step(batch.stdout), L.acc), { HEALTH_STUB: stub })
    assert.equal(report.status, 0); const out = JSON.parse(report.stdout)
    assert.deepEqual([out.status, out.verified, out.sources.deployed.commit], ['ready', 2, DEPLOYED])
        // the same lines stamped after the step finished, or before the batch observed anything, are not its output
    for (const ms of [90_000, -45_000]) {
      const control = JSON.parse((await cli(['report', '2250', '--repo', 'o/r', '--run-id', '7', '--health', 'https://dazl.ai'], fixtureFor(L.step(batch.stdout, ms), L.acc), { HEALTH_STUB: stub })).stdout)
      assert.equal(control.status, 'blocked', String(ms))
    }
    // production served another commit than the one the check ran against: the runner made no receipts to find
    const moved = await run(RUN, [m, 'https://dazl.ai', OLD, '--receipts-out', '-'], { NODE_OPTIONS: `--import=${preload}`, HEALTH_STUB: stub })
    assert.equal(moved.status, 0); assert.doesNotMatch(moved.stdout, /Proof receipt/)
  })
})

test('the report command takes a no-deploy draft from a file and releases it only at the one main commit every criterion was verified at', async () => {
  const comment = (c, rev) => ({ body: renderReceiptComment(receipt(c, { environment: { kind: 'repo', host: '' }, revision: rev, check: { kind: 'reviewer', id: 'reviewer:rev' }, evidence: { reviewer: 'rev', url: 'https://github.com/o/r/pull/1' } })), author_association: 'OWNER', user: { login: 'rev' }, created_at: '2026-12-22T15:06:00Z' })
  const two = `- [ ] ${c1.text}\n- [ ] ${c2.text}`
  const draft = write('draft.txt', `Repo check (commit ${MAIN.slice(0, 10)}): PASS\n${EVIDENCE}`)
  const fix = comments => ({ ...fixtureFor('', ACC), 'repos/o/r/issues/2250': { number: 2250, body: two, labels: [{ name: 'no-deploy' }] }, 'repos/o/r/issues/2250/comments': comments, [`repos/o/r/compare/${MAIN}...main`]: { status: 'ahead' }, [`repos/o/r/compare/${OLD}...main`]: { status: 'ahead' } })
  const args = ['report', '2250', '--repo', 'o/r', '--mode', 'enforce', '--draft', draft]
  const [x1, x2] = criteriaFromBody(two)
  const same = await cli(args, fix([comment(x1, MAIN), comment(x2, MAIN)]))
  assert.equal(same.status, 0); assert.match(JSON.parse(same.stdout).draft, /^Repo check/)
  // two commits each covering every criterion: the draft naming either one is judged at that one
  const both = fix([comment(x1, MAIN), comment(x2, MAIN), comment(x1, OLD), comment(x2, OLD)])
  assert.equal((await cli(args, both)).status, 0)
  const other = write('draft2.txt', `Repo check (commit ${OLD.slice(0, 10)}): PASS\n${EVIDENCE}`)
  assert.equal((await cli(['report', '2250', '--repo', 'o/r', '--mode', 'enforce', '--draft', other], both)).status, 0)
  const mixed = await cli(args, fix([comment(x1, MAIN), comment(x2, OLD)]))
  assert.equal(mixed.status, 1); assert.equal(JSON.parse(mixed.stdout).draft, null); assert.equal(JSON.parse(mixed.stdout).status, 'partial')
})

test('production acceptance isolation: collecting receipts leaves the batch verdict lines and exit code as they are, and only a matching site yields a receipt', async () => {
  const ok = write('ok8.sh', 'echo fine\n'), bad = write('bad2.sh', 'echo "FAIL: nope"; exit 1\n')
  const m = write('m10.json', [{ issue: 1, check: ok, criteria: [{ id: 'c1', revision: c1.revision }] }, { issue: 2, check: bad }, { issue: 3, check: ok, evidenceOnly: true }])
  const legacy = (word, ok3) => [word(1), 'FAIL #2 (exit 1): FAIL: nope', ok3, '  #2 FAIL: nope', '1 complete check passed, 1 supporting check passed, 1 failed'].sort()
  const staging = legacy(n => `Staging check (${DEPLOYED}): ok #${n}  fine`, `Staging check (${DEPLOYED}): ok #3  fine`)
  const prod = legacy(n => `Quest live check (prod ${DEPLOYED}): PASS #${n}  fine`, `Supporting evidence (prod ${DEPLOYED}): #3  fine`)
  const verdict = out => out.split('\n').filter(l => l && !/receipt|^::warning/i.test(l)).sort()
  // two cases are compared: a loopback base, whose passes print the staging line, and the canonical production origin (served here by a stand-in), whose passes print the legacy production lines
  for (const [site, receipted, canonical] of [[DEPLOYED, true, false], [OLD, false, false], [DEPLOYED, true, true], [OLD, false, true]]) await health(site, async stub => {
    const at = canonical ? 'https://dazl.ai' : stub, env = canonical ? { NODE_OPTIONS: `--import=${preload}`, HEALTH_STUB: stub } : {}
    const plain = await run(RUN, [m, at, DEPLOYED], env), withReceipts = await run(RUN, [m, at, DEPLOYED, '--receipts-out', '-'], env)
    assert.equal(withReceipts.status, 1); assert.equal(plain.status, 1)
    const expected = canonical ? prod : staging
    assert.deepEqual(verdict(plain.stdout), expected); assert.deepEqual(verdict(withReceipts.stdout), expected)
    assert.equal(/^Proof receipt v1:/m.test(withReceipts.stdout), receipted)
    assert.equal(/::warning::#1: no receipts/.test(withReceipts.stdout), !receipted)
  })
})

test('a criterion text under an indented heading stays in its item', () => {
  const b = '- [ ] Show totals\n  ## Rules\n  - round to cents\n## Next section\n- [ ] other'
  assert.deepEqual(criteriaFromBody(b).map(c => c.text), ['Show totals ## Rules - round to cents', 'other'])
  assert.notEqual(criteriaFromBody(b)[0].revision, criteriaFromBody(b.replace('cents', 'euros'))[0].revision)
})

test('a modelled partial with observed and missing criteria, and a later reopen that voids the observed ones (local fixture, not a historical attestation)', () => {
  // Modelled on DAZL-137's reading of #1038: an earlier live check covered the table, the panel and the bulk bar but not 15 visible
  // rows, bulk push to the CRM or sort persistence, and the issue was reopened afterwards. The wording is paraphrased; revisions,
  // times and receipts below are local stand-ins, never receipts issued for that issue.
  const modelled = { number: 1038, body: ['The leads table lists leads', 'The detail panel opens from a row', 'The bulk bar appears on selection', '15 rows are visible without scrolling', 'Bulk push sends selected leads to the CRM', 'Sort order persists after reload'].map(t => `- [ ] ${t}`).join('\n') }
  const cs = criteriaFromBody(modelled.body)
  const observed = cs.slice(0, 3).map(c => ({ ...receipt(c), issue: 1038 }))
  const before = reportIssue({ issue: modelled, receipts: observed, deployed: DEPLOYED, lastReopenedAt: null })
  assert.deepEqual([before.status, before.verified, before.missing], ['partial', 3, ['c4', 'c5', 'c6']])
  const reopened = reportIssue({ issue: modelled, receipts: observed, deployed: DEPLOYED, lastReopenedAt: '2026-12-22T16:00:00Z' })
  assert.deepEqual([reopened.status, reopened.verified], ['blocked', 0])
  assert.ok(reopened.rows[0].rejected[0].reasons.some(x => x.startsWith('pre-reopen')))
})

test('a criterion keeps whitespace inside inline code and its indented continuation paragraphs, and a flush paragraph ends it', () => {
  const items = b => criteriaFromBody(b).map(c => c.text)
  assert.deepEqual(items('- [ ] Show the total\n\n  as the `a  b` code\n\nplain paragraph\n- [ ] next'), ['Show the total as the `a  b` code', 'next'])
  assert.notEqual(criterionRevision('use `a  b` here'), criterionRevision('use `a b` here'))
  assert.equal(criterionRevision('use  `a b`\nhere'), criterionRevision('use `a b` here'))
  assert.notEqual(criteriaFromBody('- [ ] one\n\n  second paragraph')[0].revision, criteriaFromBody('- [ ] one\n\n  changed paragraph')[0].revision)
})

test('a no-deploy issue is ready only at one main commit: criteria verified at different commits are partial', () => {
  const two = { number: 2250, body: `- [ ] ${c1.text}\n- [ ] ${c2.text}` }
  const [x1, x2] = criteriaFromBody(two.body)
  const repoReceipt = (c, rev) => receipt(c, { environment: { kind: 'repo', host: '' }, revision: rev, check: { kind: 'reviewer', id: 'reviewer:rev' }, evidence: { reviewer: 'rev', url: 'https://github.com/o/r/pull/1' } })
  const go = receipts => reportIssue({ issue: two, labels: ['no-deploy'], receipts, onMain: new Set([MAIN, OLD]), lastReopenedAt: null })
  const same = go([repoReceipt(x1, MAIN), repoReceipt(x2, MAIN)])
  assert.deepEqual([same.status, same.revision], ['ready', MAIN])
  const mixed = go([repoReceipt(x1, MAIN), repoReceipt(x2, OLD)])
  assert.equal(mixed.status, 'partial'); assert.equal(mixed.verified, 1)
  assert.ok(mixed.rows.some(r => r.rejected.some(x => x.reasons.some(w => w.startsWith('wrong revision')))))
})

test('a no-deploy draft prefix matching two fully verified commits, or a non-string revision, never releases a draft or aborts the report', () => {
  const two = { number: 2250, body: `- [ ] ${c1.text}` }
  const [x1] = criteriaFromBody(two.body)
  const A = 'abcdef01' + '0'.repeat(32), B = 'abcdef01' + '1'.repeat(32)
  const repoReceipt = (rev, over = {}) => receipt(x1, { environment: { kind: 'repo', host: '' }, revision: rev, check: { kind: 'reviewer', id: 'reviewer:rev' }, evidence: { reviewer: 'rev', url: 'https://github.com/o/r/pull/1' }, ...over })
  const go = (receipts, named) => reportIssue({ issue: two, labels: ['no-deploy'], receipts, onMain: new Set([A, B]), lastReopenedAt: null, named })
  const both = go([repoReceipt(A), repoReceipt(B)], 'abcdef01')
  assert.equal(both.ambiguous, true)
  assert.match(draftProblem(`Repo check (commit abcdef01): PASS\n${EVIDENCE}`, both), /more than one/)
  assert.equal(go([repoReceipt(A), repoReceipt(B)], A.slice(0, 9)).ambiguous, false)
  const odd = go([repoReceipt([A])], null)
  assert.equal(odd.status, 'blocked'); assert.ok(odd.rows[0].rejected[0].reasons.some(x => /revision must be a string/.test(x)))
})

test('the report command refuses missing arguments and enforce without a draft before reading anything from GitHub', async () => {
  for (const args of [['report'], ['report', '2250'], ['report', 'x', '--repo', 'o/r'], ['report', '2250', '--repo', 'o/r', '--mode', 'enforce']]) {
    const r = await cli(args, fixtureFor('', ACC))
    assert.equal(r.status, 2, args.join(' ')); assert.deepEqual(r.calls, [], args.join(' '))
  }
})

// The rehearsal starts the batch runner from the installed release bundle, which carries ops/ only (its first deploy failed with
// ERR_MODULE_NOT_FOUND when the runner reached .github/scripts through the receipt module). The runner and the coverage
// inventory must therefore load from ops/ alone; the issue report needs the checkout and says so by failing to load.
test('the batch runner and the inventory load from a copy that holds only ops/', () => {
  const lone = mkdtempSync(join(tmpdir(), 'ops-only-'))
  spawnSync('cp', ['-r', new URL('../../ops', import.meta.url).pathname, lone])
  const run = spawnSync(process.execPath, [join(lone, 'ops/acceptance/run-batch.mjs')], { encoding: 'utf8' })
  assert.doesNotMatch(run.stderr, /ERR_MODULE_NOT_FOUND/)
  assert.match(run.stderr + run.stdout, /usage: run-batch\.mjs/)
  const inv = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(join(lone, 'ops/acceptance/coverage.mjs'))}).then(() => console.log('loaded'))`], { encoding: 'utf8' })
  assert.match(inv.stdout, /loaded/, inv.stderr)
  const report = spawnSync(process.execPath, [join(lone, 'ops/acceptance/receipts.mjs'), 'report'], { encoding: 'utf8' })
  assert.match(report.stderr, /ERR_MODULE_NOT_FOUND.*live-check-gate/s)
})
