#!/usr/bin/env node
// Per-criterion proof receipts (version 1) for the acceptance runner. A receipt says that ONE check, or ONE reviewer,
// observed ONE criterion of ONE issue pass on a named environment at a full revision. It is evidence for the existing
// issue gate (.github/scripts/live-check-gate.mjs) and never replaces it: nothing here posts a comment, closes an issue
// or touches a deploy. Close preparation reads receipts; a person still writes the comment and closes the issue.
//
// usage: node ops/acceptance/receipts.mjs report <issue.json> [--receipts f.json] [--comments f.json] [--deployed <sha>]
//          [--main-commit <sha>] [--reopened-at <iso>] [--mode shadow|enforce]
//   issue.json  {"number": N, "body": "<issue body with - [ ] criteria>", "labels": ["no-deploy", ...]}
//   --receipts  array of receipts, e.g. from run-batch --receipts-out
//   --comments  the issue's GitHub comments; a receipt counts from them only when a maintainer posted it
// Prints the report as JSON. Exits 1 only in enforce mode when the issue is not ready.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const RECEIPT_VERSION = 1
export const MARKER = 'dazl-proof-receipt'
export const PROD_HOST = 'dazl.ai'
export const NO_DEPLOY_LABEL = 'no-deploy'
// Same maintainer set as the live-check gate: a receipt a stranger can post proves nothing.
const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const FULL_SHA = /^[0-9a-f]{40}$/

const sha256 = text => createHash('sha256').update(text).digest('hex')

// A criterion's revision changes whenever its words change, so a receipt for the old words cannot cover the new ones.
// Whitespace and case are folded so a reformat does not invalidate proof; the checkbox state is not part of it.
export const criterionRevision = text => sha256(String(text).replace(/\s+/g, ' ').trim().toLowerCase()).slice(0, 12)

// The "- [ ] ..." checklist docs/PROCESS.md asks for on an issue with 3+ merged PRs. Ids are positions: moving or
// editing a criterion changes its id or revision, which makes older receipts stale rather than silently reused.
export function criteriaFromBody(body) {
  const out = []
  for (const line of String(body ?? '').replace(/\r/g, '').split('\n')) {
    const m = /^[ \t]{0,3}[-*+][ \t]+\[[ xX]\][ \t]+(\S.*)$/.exec(line)
    if (m) out.push({ id: `c${out.length + 1}`, text: m[1].trim(), revision: criterionRevision(m[1]) })
  }
  return out
}

export function environmentOf(baseUrl) {
  let host = ''
  try { host = new URL(baseUrl).host.toLowerCase() } catch { /* an unreadable URL is not prod */ }
  return { kind: host === PROD_HOST ? 'prod' : 'staging', host }
}

// A scripted receipt, built by the runner after a check passed. `evidenceOnly` entries are recorded as supporting.
export function buildScriptedReceipt({ issue, criterion, check, checkDigest, baseUrl, sha, evidenceOnly, observedAt, runId, runUrl }) {
  return {
    receipt: RECEIPT_VERSION, issue, criterion: { id: criterion.id, revision: criterion.revision },
    check: { kind: 'scripted', id: check, digest: checkDigest },
    environment: environmentOf(baseUrl), revision: sha, observedAt, result: 'pass',
    scope: evidenceOnly ? 'supporting' : 'complete',
    evidence: { runId: runId ?? null, runUrl: runUrl ?? null },
  }
}

// Text of a receipt comment for a person to review and post. This module never posts it.
export const renderReceiptComment = r =>
  `<!-- ${MARKER} ${JSON.stringify(r)} -->\nProof receipt v${r.receipt}: #${r.issue} ${r.criterion.id} (${r.criterion.revision}) ${r.result} on ${r.environment.kind} at ${r.revision}`

// Receipt markers count only from the maintainer's own prose. Quoted and code content is citation, not proof.
const authoredText = body => {
  const text = String(body).replace(/\r/g, '').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
    .replace(/<(pre|code|blockquote)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/^[ \t]*(```+|~~~+)[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, '')
    .replace(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g, '')
  const out = []
  let quoted = false
  for (const line of text.split('\n')) {
    if (/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*>/.test(line)) { quoted = true; continue }
    if (quoted && line.trim() !== '') continue
    quoted = false
    if (!/^(?: {4}|\t)/.test(line)) out.push(line)
  }
  return out.join('\n')
}

// Receipts from GitHub comments: only a maintainer's comment counts, and a reviewer receipt must name its own author.
export function receiptsFromComments(comments) {
  const out = []
  for (const c of Array.isArray(comments) ? comments : []) {
    if (typeof c?.body !== 'string' || !TRUSTED.has(c.author_association)) continue
    for (const m of authoredText(c.body).matchAll(new RegExp(`<!--\\s*${MARKER}\\s+(\\{[\\s\\S]*?\\})\\s*-->`, 'g'))) {
      let r
      try { r = JSON.parse(m[1]) } catch { continue }
      if (r?.check?.kind === 'reviewer' && r.evidence?.reviewer !== c.user?.login) continue
      out.push(r)
    }
  }
  return out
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
  if (r.check?.kind === 'reviewer') need(r.evidence?.reviewer && r.evidence?.url, 'reviewer and evidence link')
  if (r.result !== 'pass') why.push(`not a pass: ${r.result}`)
  if (r.criterion.revision !== current.revision) why.push(`stale: criterion changed since revision ${r.criterion.revision}`)
  if (r.scope !== 'complete') why.push('supporting-only: covers part of the criterion')
  if (r.environment?.kind === 'staging' || (live && r.environment.host !== PROD_HOST)) why.push('staging-only: not the production site')
  if (live && FULL_SHA.test(r.revision ?? '') && ctx.deployed && r.revision !== ctx.deployed) why.push(`wrong revision: ${r.revision.slice(0, 8)} is not the deployed ${ctx.deployed.slice(0, 8)}`)
  if (live && !ctx.deployed) why.push('wrong revision: no deployed revision to compare with')
  if (repo && !ctx.noDeploy) why.push(`wrong environment: a repo check counts only on an issue labelled ${NO_DEPLOY_LABEL}`)
  if (repo && ctx.noDeploy && FULL_SHA.test(r.revision ?? '') && r.revision !== ctx.mainCommit) why.push('wrong revision: not the main commit that holds the deliverable')
  if (live && ctx.noDeploy) why.push(`wrong environment: a ${NO_DEPLOY_LABEL} issue closes on a repo check`)
  if (ctx.lastReopenedAt) {
    const reopenedAt = Date.parse(ctx.lastReopenedAt)
    if (!Number.isFinite(reopenedAt)) why.push('incomplete: invalid reopenedAt time')
    else if (Number.isFinite(Date.parse(r.observedAt)) && Date.parse(r.observedAt) <= reopenedAt)
      why.push(`pre-reopen: observed before the issue was reopened (${ctx.lastReopenedAt})`)
  }
  return why
}

// ready: every criterion has an eligible receipt. partial: some do. blocked: none do, or the issue lists no criteria.
export function reportIssue({ issue, labels = [], receipts = [], deployed = null, mainCommit = null, lastReopenedAt = null }) {
  const criteria = criteriaFromBody(issue.body)
  const noDeploy = labels.map(l => String(typeof l === 'string' ? l : l?.name ?? '').toLowerCase()).includes(NO_DEPLOY_LABEL)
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

function main(argv) {
  const [cmd, issueFile, ...rest] = argv
  if (cmd !== 'report' || !issueFile) { console.error('usage: receipts.mjs report <issue.json> [options]'); return 2 }
  const opt = name => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : null }
  const json = f => JSON.parse(readFileSync(f, 'utf8'))
  const issue = json(issueFile)
  const mode = opt('mode') ?? 'shadow'
  const receipts = [
    ...(opt('receipts') ? json(opt('receipts')) : []),
    ...(opt('comments') ? receiptsFromComments(json(opt('comments'))) : []),
  ]
  const report = reportIssue({ issue, labels: issue.labels ?? [], receipts, deployed: opt('deployed'), mainCommit: opt('main-commit'), lastReopenedAt: opt('reopened-at') })
  const close = prepareClose({ report, draft: '(existing comment draft)', mode })
  console.log(JSON.stringify({ mode, status: report.status, verified: report.verified, criteria: report.criteria, missing: report.missing, wouldBlock: close.wouldBlock, rows: report.rows.map(({ id, text, state, rejected }) => ({ id, text, state, rejected })), unlinked: report.unlinked }, null, 2))
  return mode === 'enforce' && close.wouldBlock ? 1 : 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)))
