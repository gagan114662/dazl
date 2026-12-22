#!/usr/bin/env node
// Per-criterion proof receipts (version 1) for the acceptance runner. A receipt says that ONE check, or ONE reviewer,
// observed ONE criterion of ONE issue pass on a named environment at a full revision. It is evidence for the existing
// issue gate (.github/scripts/live-check-gate.mjs) and never replaces it: nothing here posts a comment, closes an issue
// or touches a deploy. Close preparation reads receipts; a person still writes the comment and closes the issue.
//
// usage: node ops/acceptance/receipts.mjs report <issue.json> --events <events.json> [--comments f.json]
//          [--run-log log.txt --run-id N --runs runs.json] [--health <base-url>] [--main-commit <sha>] [--mode shadow|enforce --draft f.txt]
//   issue.json  the GitHub issue as read from the API: number, body, labels
//   --events    the issue's GitHub events; the last "reopened" one is the cutoff. Without it the reopen history is unread and
//               nothing verifies.
//   --comments  the issue's GitHub comments; a receipt counts from them only when a maintainer posted it on a line of its own
//   --run-log   the recorded output of one deploy run, with --run-id and --runs (GitHub workflow runs): its "Proof receipt" lines
//               count only when that run finished, is a production deploy, and each line names it
//   --health    the site to read the served commit from (/api/health); the deployed revision is observed, never typed
// README: ops/acceptance/README.md. Exits 1 only in enforce mode when the issue is not ready.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ownText } from '../../.github/scripts/live-check-gate.mjs'

export const RECEIPT_VERSION = 1
export const MARKER = 'dazl-proof-receipt'
export const PROD_HOST = 'dazl.ai'
export const NO_DEPLOY_LABEL = 'no-deploy'
// Same maintainer set as the live-check gate: a receipt a stranger can post proves nothing.
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const FULL_SHA = /^[0-9a-f]{40}$/

const sha256 = text => createHash('sha256').update(text).digest('hex')

export const CRITERIA_VERSION = 1
// A criterion's revision changes whenever its words change, so a receipt for the old words cannot cover the new ones.
// Only whitespace is folded (a reflow keeps proof); case and punctuation can matter in a literal, so they count. The
// parser version is part of the hash: a change to how items are read makes older receipts stale rather than reused.
export const criterionRevision = text => sha256(`criteria-v${CRITERIA_VERSION}\n${String(text).replace(/\s+/g, ' ').trim()}`).slice(0, 12)

// The "- [ ]" checklist docs/PROCESS.md asks for. Only the issue's own text counts (no quoted, fenced, commented or code
// examples, same reading as the live-check gate) and an item is its first line plus the indented lines that continue it.
// Ids are positions: moving or editing a criterion changes its id or revision, which makes older receipts stale.
export function criteriaFromBody(body) {
  const out = []
  let open = null
  for (const line of ownText(String(body ?? '')).split('\n')) {
    const m = /^[ \t]{0,3}[-*+][ \t]+\[[ xX]\][ \t]+(\S.*)$/.exec(line)
    if (m) { open = [m[1]]; out.push(open) } else if (open && /^[ \t]{2,}\S/.test(line)) { open.push(line.trim()) } else { open = null }
  }
  return out.map((parts, i) => { const text = parts.join(' '); return { id: `c${i + 1}`, text, revision: criterionRevision(text) } })
}

// One definition of a valid manifest "criteria" list, used by the runner and by the coverage inventory so the inventory
// never promises a link the runner cannot use. `complete` marks criteria a check proves whole on an evidenceOnly entry.
export const validCriteria = list => Array.isArray(list) && list.length > 0 &&
  list.every(c => c && typeof c === 'object' && /^c[1-9]\d*$/.test(c.id) && /^[0-9a-f]{12}$/.test(c.revision) &&
    (c.complete === undefined || typeof c.complete === 'boolean')) && new Set(list.map(c => c.id)).size === list.length

export function environmentOf(baseUrl) {
  let host = ''
  try { host = new URL(baseUrl).host.toLowerCase() } catch { /* an unreadable URL is not prod */ }
  return { kind: host === PROD_HOST ? 'prod' : 'staging', host }
}

// The commit the site itself says it serves, read over the network; null when it cannot be read. The deploy workflow's own
// smoke step reads the same field, so a receipt is bound to what was observed, not to the revision the caller asked for.
export async function observeRevision(baseUrl, fetchImpl = fetch) {
  try {
    const r = await fetchImpl(new URL('/api/health', baseUrl), { signal: AbortSignal.timeout(15_000) })
    const commit = r.ok ? (await r.json())?.commit : null
    return FULL_SHA.test(commit ?? '') ? commit : null
  } catch { return null }
}

// A scripted receipt, built by the runner after a check passed. `complete` is whether this check proves the whole criterion.
export function buildScriptedReceipt({ issue, criterion, check, checkDigest, baseUrl, revision, complete, observedAt, runId, runUrl }) {
  return {
    receipt: RECEIPT_VERSION, issue, criterion: { id: criterion.id, revision: criterion.revision },
    check: { kind: 'scripted', id: check, digest: checkDigest },
    environment: environmentOf(baseUrl), revision, observedAt, result: 'pass',
    scope: complete ? 'complete' : 'supporting',
    evidence: { runId: runId ?? null, runUrl: runUrl ?? null },
  }
}

// A receipt line for a person to review and post. This module never posts it.
export const renderReceiptComment = r => `Proof receipt v${r.receipt}: ${JSON.stringify(r)}`

// Receipts from GitHub comments: only a maintainer's comment counts, only on a line of the comment's own text (a quoted,
// fenced or commented example is someone citing the format), and a reviewer receipt must name the comment's own author.
export function receiptsFromComments(comments) {
  const out = []
  for (const c of Array.isArray(comments) ? comments : []) {
    if (typeof c?.body !== 'string' || !TRUSTED.has(c.author_association)) continue
    for (const m of ownText(c.body).matchAll(new RegExp(`^ {0,3}Proof receipt v${RECEIPT_VERSION}: (\\{.*\\})[ \\t]*$`, 'gm'))) {
      let r
      try { r = JSON.parse(m[1]) } catch { continue }
      if (r?.check?.kind === 'reviewer' && r.evidence?.reviewer !== c.user?.login) continue
      out.push(r)
    }
  }
  return out
}

// Runner receipts are read from the recorded output of a finished production deploy run: the run must exist on GitHub
// (`runs`, the workflow-run records) and each "Proof receipt v1: {...}" log line must name that same run. Log lines may carry
// GitHub's leading timestamp. A run's existence alone proves nothing; its own printed lines are the evidence.
export function receiptsFromRunLog(log, runId, runs) {
  const run = (Array.isArray(runs) ? runs : []).find(r => String(r?.id) === String(runId) && r.status === 'completed' && /(^|\/)prod-deploy\.yml$/.test(r.path ?? ''))
  const accepted = [], unverified = []
  if (!run) return { accepted, unverified, run: null }
  for (const line of String(log ?? '').replace(/\r/g, '').split('\n')) {
    const m = new RegExp(`^(?:\\S+Z )?Proof receipt v${RECEIPT_VERSION}: (\\{.*\\})\\s*$`).exec(line)
    if (!m) continue
    let r
    try { r = JSON.parse(m[1]) } catch { continue }
    ;(String(r?.evidence?.runId) === String(run.id) && r.evidence.runUrl === run.html_url ? accepted : unverified).push(r)
  }
  return { accepted, unverified, run }
}

// created_at of the last "reopened" event; null when there is none; undefined when the history was not read or is malformed.
export function lastReopened(events) {
  if (!Array.isArray(events)) return undefined
  const times = events.filter(e => e?.event === 'reopened').map(e => e.created_at)
  if (times.some(t => !Number.isFinite(Date.parse(t)))) return undefined
  return times.sort().pop() ?? null
}

// Reasons this receipt cannot prove this criterion; [] means it can. Every reason is named so a missing criterion says why.
export function rejections(r, ctx) {
  const why = []
  const need = (ok, what) => { if (!ok) why.push(`incomplete: ${what}`) }
  if (!r || typeof r !== 'object') return ['incomplete: not an object']
  if (r.receipt !== RECEIPT_VERSION) return [`incomplete: unknown receipt version ${r.receipt}`]
  if (!Number.isSafeInteger(r.issue) || !r.criterion?.id || !r.criterion?.revision) return ['unlinked: no issue or criterion']
  if (r.issue !== ctx.issue) return [`unlinked: receipt is for #${r.issue}, not #${ctx.issue}`]
  const current = ctx.criteria.find(c => c.id === r.criterion.id)
  if (!current) return [`unlinked: criterion ${r.criterion.id} is not on the issue`]
  const live = r.environment?.kind === 'prod'
  const repo = r.environment?.kind === 'repo'
  need(['prod', 'staging', 'repo'].includes(r.environment?.kind), 'environment')
  need(FULL_SHA.test(r.revision ?? ''), 'full 40-character revision')
  need(Number.isFinite(Date.parse(r.observedAt)), 'observedAt time')
  need(r.check?.id && ['scripted', 'reviewer'].includes(r.check?.kind), 'check identity')
  if (r.check?.kind === 'scripted') need(r.check.digest && (r.evidence?.runId || r.evidence?.runUrl), 'check digest and run')
  if (r.check?.kind === 'reviewer') need(r.evidence?.reviewer && /^https:\/\/github\.com\//.test(r.evidence?.url ?? ''), 'reviewer and GitHub evidence link')
  if (r.result !== 'pass') why.push(`not a pass: ${r.result}`)
  if (r.criterion.revision !== current.revision) why.push(`stale: criterion changed since revision ${r.criterion.revision}`)
  if (r.scope !== 'complete') why.push('supporting-only: covers part of the criterion')
  if (r.environment?.kind === 'staging' || (live && r.environment.host !== PROD_HOST)) why.push('staging-only: not the production site')
  if (live && FULL_SHA.test(r.revision ?? '') && ctx.deployed && r.revision !== ctx.deployed) why.push(`wrong revision: ${r.revision.slice(0, 8)} is not the deployed ${ctx.deployed.slice(0, 8)}`)
  if (live && !ctx.deployed) why.push('wrong revision: no deployed revision to compare with')
  if (repo && !ctx.noDeploy) why.push(`wrong environment: a repo check counts only on an issue labelled ${NO_DEPLOY_LABEL}`)
  if (repo && ctx.noDeploy && FULL_SHA.test(r.revision ?? '') && r.revision !== ctx.mainCommit) why.push('wrong revision: not the main commit that holds the deliverable')
  if (live && ctx.noDeploy) why.push(`wrong environment: a ${NO_DEPLOY_LABEL} issue closes on a repo check`)
  if (ctx.lastReopenedAt === undefined || (ctx.lastReopenedAt !== null && !Number.isFinite(Date.parse(ctx.lastReopenedAt)))) why.push('unread: the issue\'s reopen history was not read')
  else if (ctx.lastReopenedAt && Date.parse(r.observedAt) <= Date.parse(ctx.lastReopenedAt)) why.push(`pre-reopen: observed before the issue was reopened (${ctx.lastReopenedAt})`)
  return why
}

// ready: every criterion has an eligible receipt. partial: some do. blocked: none do, or the issue lists no criteria.
export function reportIssue({ issue, labels = [], receipts = [], deployed = null, mainCommit = null, lastReopenedAt }) {
  const criteria = criteriaFromBody(issue.body)
  const noDeploy = labels.map(l => String(l).toLowerCase()).includes(NO_DEPLOY_LABEL)
  const ctx = { issue: issue.number, criteria, deployed, mainCommit, noDeploy, lastReopenedAt }
  const rows = criteria.map(c => {
    const rejected = []
    let eligible = null
    for (const r of receipts) {
      if (r?.issue === issue.number && r?.criterion?.id !== c.id) continue
      const why = rejections(r, ctx)
      if (why.length === 0) { eligible ??= r } else if (r?.issue === issue.number) rejected.push({ check: r?.check?.id ?? null, reasons: why })
    }
    return { id: c.id, revision: c.revision, text: c.text, state: eligible ? 'verified' : 'missing', receipt: eligible, rejected }
  })
  const unlinked = receipts.filter(r => rejections(r, ctx).some(x => x.startsWith('unlinked')))
    .map(r => ({ check: r?.check?.id ?? null, reasons: rejections(r, ctx) }))
  const verified = rows.filter(r => r.state === 'verified').length
  const status = rows.length === 0 ? 'blocked' : verified === rows.length ? 'ready' : verified > 0 ? 'partial' : 'blocked'
  return {
    issue: issue.number, status, verified, criteria: rows.length,
    missing: rows.filter(r => r.state === 'missing').map(r => r.id),
    ...(rows.length === 0 ? { reason: 'the issue lists no "- [ ]" acceptance criteria' } : {}),
    rows, unlinked,
  }
}

// Gate in front of the existing close comment. `draft` is the comment text the caller already has; this never writes
// one. Shadow keeps today's behaviour and only reports what enforce would do; enforce releases the draft only when ready.
export function prepareClose({ report, draft, mode = 'shadow' }) {
  if (mode !== 'shadow' && mode !== 'enforce') throw new Error(`unknown mode ${mode}`)
  const wouldBlock = report.status !== 'ready'
  if (mode === 'shadow') return { mode, draft, status: report.status, missing: report.missing, wouldBlock }
  return { mode, draft: wouldBlock ? null : draft, status: report.status, missing: report.missing, wouldBlock }
}

// The report as the operator reads it: each criterion's binding (id, revision) and the receipt that verified it, or why
// each receipt was rejected, so the manifest's "criteria" can be written from it.
export const describe = (report, unverified = []) => ({
  issue: report.issue, status: report.status, verified: report.verified, criteria: report.criteria, missing: report.missing,
  ...(report.reason ? { reason: report.reason } : {}),
  rows: report.rows.map(({ id, revision, text, state, receipt, rejected }) => ({ id, revision, text, state, rejected,
    ...(receipt ? { receipt: { check: receipt.check, environment: receipt.environment, revision: receipt.revision, observedAt: receipt.observedAt, evidence: receipt.evidence } } : {}) })),
  unlinked: report.unlinked, unverified: unverified.length,
})

async function main(argv) {
  const [cmd, issueFile, ...rest] = argv
  if (cmd !== 'report' || !issueFile) { console.error('usage: receipts.mjs report <issue.json> [options]'); return 2 }
  const opt = name => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : null }
  const json = f => JSON.parse(readFileSync(f, 'utf8'))
  const mode = opt('mode') ?? 'shadow'
  if (mode === 'enforce' && !opt('draft')) { console.error('enforce needs --draft <file>: the close comment to release'); return 2 }
  const issue = json(issueFile)
  const fromRuns = opt('run-log') ? receiptsFromRunLog(readFileSync(opt('run-log'), 'utf8'), opt('run-id'), opt('runs') ? json(opt('runs')) : []) : { accepted: [], unverified: [] }
  const receipts = [...fromRuns.accepted, ...(opt('comments') ? receiptsFromComments(json(opt('comments'))) : [])]
  const labels = (issue.labels ?? []).map(l => typeof l === 'string' ? l : l?.name)
  const report = reportIssue({
    issue, labels, receipts, mainCommit: opt('main-commit'),
    deployed: opt('health') ? await observeRevision(opt('health')) : null,
    lastReopenedAt: opt('events') ? lastReopened(json(opt('events'))) : undefined,
  })
  const close = prepareClose({ report, draft: opt('draft') ? readFileSync(opt('draft'), 'utf8') : null, mode })
  console.log(JSON.stringify({ mode, wouldBlock: close.wouldBlock, ...describe(report, fromRuns.unverified), ...(mode === 'enforce' ? { draft: close.draft } : {}) }, null, 2))
  return mode === 'enforce' && close.wouldBlock ? 1 : 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)))
