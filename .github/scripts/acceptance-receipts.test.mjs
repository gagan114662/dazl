// Per-criterion proof receipts (DAZL-147 part 3): a criterion is verified only by a receipt for its current words, on
// production, at the revision the site served, after the last reopen, from a source GitHub vouches for. Fixtures mirror the
// real manifest shape and a checklist issue body; no tenant data.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inventory } from '../../ops/acceptance/coverage.mjs'
import {
  criteriaFromBody, criterionRevision, validCriteria, reportIssue, prepareClose, receiptsFromComments, receiptsFromRunLog, lastReopened,
  renderReceiptComment, buildScriptedReceipt, observeRevision, rejections,
} from '../../ops/acceptance/receipts.mjs'

const RUN = new URL('../../ops/acceptance/run-batch.mjs', import.meta.url).pathname
const CLI = new URL('../../ops/acceptance/receipts.mjs', import.meta.url).pathname
const dir = mkdtempSync(join(tmpdir(), 'rcpt-'))
const DEPLOYED = 'a'.repeat(40), OLD = 'b'.repeat(40), MAIN = 'c'.repeat(40)
const body = '## Remaining\n- [ ] Dates on lead cards follow the buyer locale\n  and keep the original day\n- [x] Contacts keep their country prefix\nnot a criterion'
const issue = { number: 2250, body }
const [c1, c2] = criteriaFromBody(body)
const receipt = (c, over = {}) => ({
  receipt: 1, issue: 2250, criterion: { id: c.id, revision: c.revision },
  check: { kind: 'scripted', id: 'ops/acceptance/checks/localized-event-dates-2250.sh', digest: 'd'.repeat(64) },
  environment: { kind: 'prod', host: 'dazl.ai' }, revision: DEPLOYED, observedAt: '2026-12-22T15:00:00.000Z', result: 'pass',
  scope: 'complete', evidence: { runId: '99', runUrl: 'https://github.com/o/r/actions/runs/99' }, ...over,
})
const ctx = { issue: 2250, criteria: [c1, c2], deployed: DEPLOYED, mainCommit: MAIN, noDeploy: false, lastReopenedAt: null }
const rep = (receipts, over = {}) => reportIssue({ issue, receipts, deployed: DEPLOYED, lastReopenedAt: null, ...over })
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

test('criteria are the issue\'s own checklist items: continuation lines join, fenced, quoted and commented examples do not count', () => {
  assert.deepEqual(criteriaFromBody(body).map(c => c.text), ['Dates on lead cards follow the buyer locale and keep the original day', 'Contacts keep their country prefix'])
  const noisy = '- [ ] real\n```\n- [ ] fenced example\n```\n> - [ ] quoted example\n<!-- - [ ] hidden example -->\n- [ ] second'
  assert.deepEqual(criteriaFromBody(noisy).map(c => c.text), ['real', 'second'])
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
  for (const bad of [[], 'c1', [{ id: 'c1' }], [{ id: 'x', revision: '0123456789ab' }], [{ id: 'c1', revision: 'short' }], [ok[0], ok[0]], [{ ...ok[0], complete: 'yes' }]]) assert.equal(validCriteria(bad), false)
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
  assert.equal(lastReopened([{ event: 'closed', created_at: 'x' }, { event: 'reopened', created_at: '2026-12-20T00:00:00Z' }, { event: 'reopened', created_at: '2026-12-21T00:00:00Z' }]), '2026-12-21T00:00:00Z')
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
  const go = over => reportIssue({ issue: one, labels: ['no-deploy'], receipts: [repo], mainCommit: MAIN, lastReopenedAt: null, ...over })
  assert.equal(go().status, 'ready')
  assert.equal(go({ mainCommit: OLD }).status, 'blocked')
  assert.ok(rejections(repo, ctx).some(x => x.startsWith('wrong environment')))
  assert.ok(rejections(receipt(c1), { ...ctx, noDeploy: true }).some(x => x.startsWith('wrong environment')))
})

test('receipts from comments: a maintainer\'s own line counts; quoted, fenced, commented or stranger copies do not; a reviewer names themself', () => {
  const r = receipt(c1, { check: { kind: 'reviewer', id: 'reviewer:rev' }, evidence: { reviewer: 'rev', url: 'https://github.com/o/r/issues/1#issuecomment-1' } })
  const line = renderReceiptComment(r)
  const c = (text, assoc = 'MEMBER', login = 'rev') => ({ body: text, author_association: assoc, user: { login } })
  assert.equal(receiptsFromComments([c(line)]).length, 1)
  for (const copy of [`> ${line}`, '```\n' + line + '\n```', `<!-- ${line} -->`, `see \`${line}\``, `    ${line}`]) assert.equal(receiptsFromComments([c(copy)]).length, 0, copy)
  assert.equal(receiptsFromComments([c(line, 'NONE')]).length, 0)
  assert.equal(receiptsFromComments([c(line, 'MEMBER', 'someone-else')]).length, 0)
  assert.deepEqual(rejections(receiptsFromComments([c(line)])[0], ctx), [])
  assert.ok(rejections({ ...r, evidence: { reviewer: 'rev', url: 'http://elsewhere.test/x' } }, ctx).some(x => x.startsWith('incomplete')))
})

test('runner receipts count only when read from the recorded log of a finished production deploy run, naming that run', () => {
  const real = { id: 99, html_url: 'https://github.com/o/r/actions/runs/99', status: 'completed', path: '.github/workflows/prod-deploy.yml' }
  const line = r => renderReceiptComment(r)
  const log = [`2026-12-22T15:03:45.9Z ${line(receipt(c1))}`, 'noise', line(receipt(c2))].join('\r\n')
  assert.equal(receiptsFromRunLog(log, 99, [real]).accepted.length, 2)
  // a line naming another run, or in text no step printed, does not count; the run's existence alone counts for nothing
  const other = receiptsFromRunLog(line(receipt(c1, { evidence: { runId: '98', runUrl: 'https://github.com/o/r/actions/runs/98' } })), 99, [real])
  assert.equal(other.accepted.length, 0); assert.equal(other.unverified.length, 1)
  assert.equal(receiptsFromRunLog('no receipts printed here', 99, [real]).accepted.length, 0)
  assert.equal(receiptsFromRunLog(`echo "${line(receipt(c1))}"`, 99, [real]).accepted.length, 0)
  for (const runs of [[], [{ ...real, id: 98 }], [{ ...real, status: 'in_progress' }], [{ ...real, path: '.github/workflows/other.yml' }]]) {
    assert.equal(receiptsFromRunLog(line(receipt(c1)), 99, runs).accepted.length, 0)
  }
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
  const mk = (c, complete) => buildScriptedReceipt({ issue: 2250, criterion: c, check: 'ops/acceptance/checks/x.sh', checkDigest: 'd'.repeat(64), baseUrl: 'https://dazl.ai', revision, complete, observedAt: '2026-12-22T15:00:00.000Z', runId: '99', runUrl: 'https://github.com/o/r/actions/runs/99' })
  assert.equal(rep([mk(c1, true), mk(c2, true)]).status, 'ready')
  const half = rep([mk(c1, true), mk(c2, false)])
  assert.equal(half.status, 'partial'); assert.deepEqual(half.missing, ['c2'])
  assert.equal(rep([mk(c1, false), mk(c2, false)]).status, 'blocked')
})

test('close preparation releases the caller\'s draft only when ready and only in enforce mode', () => {
  const partial = rep([receipt(c1)]), ready = rep([receipt(c1), receipt(c2)])
  assert.deepEqual(prepareClose({ report: partial, draft: 'D' }), { mode: 'shadow', draft: 'D', status: 'partial', missing: ['c2'], wouldBlock: true })
  assert.equal(prepareClose({ report: partial, draft: 'D', mode: 'enforce' }).draft, null)
  assert.equal(prepareClose({ report: ready, draft: 'D', mode: 'enforce' }).draft, 'D')
  assert.throws(() => prepareClose({ report: ready, draft: 'D', mode: 'x' }))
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
    assert.match(r.stdout, /Supporting evidence \(prod a{40}\): #2250/)
    assert.match(r.stdout, /Quest live check \(prod a{40}\): PASS #4/)
    assert.match(r.stdout, /FAIL #3/)
    const got = receiptsFromComments([{ body: r.stdout, author_association: 'OWNER', user: { login: 'x' } }])
    assert.deepEqual(got.map(x => [x.issue, x.criterion.id, x.scope, x.environment.kind, x.revision, x.evidence.runUrl]),
      [[2250, 'c1', 'complete', 'staging', DEPLOYED, 'https://github.com/o/r/actions/runs/7'], [2250, 'c2', 'supporting', 'staging', DEPLOYED, 'https://github.com/o/r/actions/runs/7']])
  })
})

test('run-batch: the receipt carries the commit the site served, not the one requested', async () => {
  const ok = write('ok2.sh', 'echo fine\n')
  const m = write('m3.json', [{ issue: 2250, check: ok, criteria: [{ id: 'c1', revision: c1.revision }] }])
  await health(OLD, async base => {
    const r = await run(RUN, [m, base, DEPLOYED, '--receipts-out', '-'])
    assert.equal(r.status, 0); assert.match(r.stdout, new RegExp(`"revision":"${OLD}"`))
  })
})

test('run-batch: an unreadable site or an unwritable receipts file never changes the verdict', async () => {
  const ok = write('ok3.sh', 'echo fine\n')
  const m = write('m4.json', [{ issue: 2250, check: ok, criteria: [{ id: 'c1', revision: c1.revision }] }])
  const down = await run(RUN, [m, 'http://127.0.0.1:1', DEPLOYED, '--receipts-out', '-'])
  assert.equal(down.status, 0); assert.match(down.stdout, /PASS #2250/); assert.match(down.stdout, /no receipts/); assert.doesNotMatch(down.stdout, /Proof receipt/)
  // a check that removes itself makes the digest read fail after it passed
  const gone = write('gone.sh', 'rm -- "$0"; echo fine\n')
  const mg = write('m6.json', [{ issue: 2250, check: gone, criteria: [{ id: 'c1', revision: c1.revision }] }])
  await health(DEPLOYED, async base => {
    const g = await run(RUN, [mg, base, DEPLOYED, '--receipts-out', '-'])
    assert.equal(g.status, 0); assert.match(g.stdout, /PASS #2250/); assert.match(g.stdout, /no receipts/)
    const r = await run(RUN, [m, base, DEPLOYED, '--receipts-out', join(dir, 'missing-dir', 'r.json')])
    assert.equal(r.status, 0); assert.match(r.stdout, /PASS #2250/); assert.match(r.stdout, /receipts not written/)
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
    assert.equal(r.status, 0); assert.match(r.stdout, /PASS #2250/); assert.doesNotMatch(r.stdout, /receipt/)
    assert.equal(hits, 0)
  } finally { srv.close() }
})

test('run-batch refuses a malformed criteria list before running any check', () => {
  const ok = write('ok4.sh', 'echo fine\n')
  for (const criteria of [[{ id: 'c1' }], [{ id: 'x', revision: '0123456789ab' }], []]) {
    const m = write('m5.json', [{ issue: 1, check: ok }, { issue: 2, check: ok, criteria }])
    const r = spawnSync(process.execPath, [RUN, m, 'https://dazl.ai', DEPLOYED], { encoding: 'utf8' })
    assert.equal(r.status, 1); assert.match(r.stdout, /FAIL #2: criteria must be/); assert.doesNotMatch(r.stdout, /PASS/)
  }
})

test('the coverage inventory lists valid criterion links and refuses what the runner refuses', () => {
  const link = [{ id: 'c1', revision: '0123456789ab' }]
  assert.deepEqual(inventory([{ number: 1 }, { number: 2 }], [{ issue: 1, check: 'a.sh', criteria: link }, { issue: 2, check: 'b.sh' }]).criterionLinked, [1])
  for (const criteria of [[], [{ id: 'c1' }], 'c1']) assert.throws(() => inventory([{ number: 1 }], [{ issue: 1, check: 'a.sh', criteria }]), /Invalid check entry/)
})

test('the report command reads GitHub records: partial in shadow, blocked from enforce without the draft, released only when ready', async () => {
  const f = {
    issue: write('i.json', issue), events: write('e.json', []),
    comments: write('c.json', [{ body: renderReceiptComment(receipt(c1)), author_association: 'MEMBER', user: { login: 'm' } }]),
    draft: write('d.txt', 'Live check (prod aaaaaaaa): PASS\nthe existing close comment'),
  }
  await health(DEPLOYED, async base => {
    const args = ['report', f.issue, '--events', f.events, '--comments', f.comments, '--health', base]
    const shadow = await run(CLI, args)
    assert.equal(shadow.status, 0)
    const out = JSON.parse(shadow.stdout)
    assert.equal(out.status, 'partial'); assert.deepEqual(out.missing, ['c2']); assert.equal(out.wouldBlock, true)
    assert.deepEqual([out.rows[0].revision, out.rows[0].receipt.revision, out.rows[0].receipt.environment.kind], [c1.revision, DEPLOYED, 'prod'])
    assert.equal(out.draft, undefined)
    const noDraft = await run(CLI, [...args, '--mode', 'enforce']); assert.equal(noDraft.status, 2)
    const held = await run(CLI, [...args, '--mode', 'enforce', '--draft', f.draft])
    assert.equal(held.status, 1); assert.equal(JSON.parse(held.stdout).draft, null)
    const both = write('c2.json', [c1, c2].map(c => ({ body: renderReceiptComment(receipt(c)), author_association: 'OWNER', user: { login: 'm' } })))
    const done = await run(CLI, ['report', f.issue, '--events', f.events, '--comments', both, '--health', base, '--mode', 'enforce', '--draft', f.draft])
    assert.equal(done.status, 0); assert.equal(JSON.parse(done.stdout).draft, readFileSync(f.draft, 'utf8'))
    // the same receipts read from a deploy run's recorded log
    const runs = write('runs.json', [{ id: 99, html_url: 'https://github.com/o/r/actions/runs/99', status: 'completed', path: '.github/workflows/prod-deploy.yml' }])
    const log = write('run.log', `2026-12-22T15:03:45.9Z ${renderReceiptComment(receipt(c1))}\n${renderReceiptComment(receipt(c2))}\n`)
    const viaLog = JSON.parse((await run(CLI, ['report', f.issue, '--events', f.events, '--run-log', log, '--run-id', '99', '--runs', runs, '--health', base])).stdout)
    assert.equal(viaLog.status, 'ready')
    const wrongRun = JSON.parse((await run(CLI, ['report', f.issue, '--events', f.events, '--run-log', log, '--run-id', '98', '--runs', runs, '--health', base])).stdout)
    assert.equal(wrongRun.status, 'blocked')
    // no events file: the reopen history is unread, so nothing verifies
    const unread = JSON.parse((await run(CLI, ['report', f.issue, '--comments', both, '--health', base])).stdout)
    assert.equal(unread.status, 'blocked')
  })
})
