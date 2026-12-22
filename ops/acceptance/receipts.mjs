#!/usr/bin/env node
// Per-criterion proof receipts (version 1) for the acceptance runner. A receipt says that ONE check, or ONE reviewer,
// observed ONE criterion of ONE issue pass on a named environment at a full revision. It is evidence for the existing
// issue gate (.github/scripts/live-check-gate.mjs) and never replaces it: nothing here posts a comment, closes an issue
// or touches a deploy. Close preparation reads receipts; a person still writes the comment and closes the issue.
//
// usage: node ops/acceptance/receipts.mjs report <issue-number> --repo <owner/repo> [--run-id <N> ...] [--health https://dazl.ai]
//          [--mode shadow|enforce --draft f.txt]
// Everything the verdict rests on is read from its source by this tool, never from a file someone supplies:
//   issue, events, comments   GitHub, through `gh api` (the last "reopened" event is the cutoff; unreadable history verifies nothing)
//   --run-id (repeatable)     that deploy run's record and its job log, through `gh api`; its "Proof receipt" lines count only
//                             when the run finished, is a production deploy, and each line names it. Several runs combine.
//   --health                  only the canonical production origin: its /api/health commit is the deployed revision (no redirects)
//   no-deploy issues          a repo receipt's revision must be on main, checked with GitHub's compare API
// A maintainer's reviewer receipt comment also counts. README: ops/acceptance/README.md. Exits 1 only in enforce mode when not ready.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// The installed release carries only ops/, and the deploy runs run-batch.mjs from there; a static import of the close gate
// would stop every deploy at module load. Only the report side needs the gate, so it is loaded when present and required there.
const gate = await import('../../.github/scripts/live-check-gate.mjs').catch(() => null)
const needGate = () => {
  if (!gate) throw new Error('the issue report needs .github/scripts/live-check-gate.mjs, which an installed release does not carry')
  return gate
}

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
// Whitespace inside an inline code span is a literal and stays as written.
const fold = text => String(text).replace(/(`+)[\s\S]*?\1|\s+/g, m => m[0] === '`' ? m : ' ').trim()
export const criterionRevision = text => sha256(`criteria-v${CRITERIA_VERSION}\n${fold(text)}`).slice(0, 12)

// The "- [ ]" checklist docs/PROCESS.md asks for. Hidden text (HTML comments, fenced and <pre>/<code> blocks) does not count;
// everything else of an item does: its first line and every following line up to a heading or the next top-level item,
// nested items, lazy continuation and indented paragraphs after a blank line included, so the revision covers the whole item.
// Ids are positions: moving or editing a criterion changes its id or revision, which makes older receipts stale.
// Only hidden text (HTML comments, fenced and <pre> blocks) is dropped; inline code and HTML are meaningful literals and stay.
const withoutHidden = body => String(body ?? '').replace(/\r/g, '').replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
  .replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/<pre\b[^>]*>[\s\S]*?(?:<\/pre\s*>|$)/gi, '')
  .replace(/^[ \t]*(```+|~~~+)[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, '')
// A criterion is a task item at the top level (indent 0-1); deeper items, lazy lines and indented lines are its text; a
// blank line followed by an unindented line, a heading, a quote or the next top-level item ends it. Quoted lines are
// someone else's words, never appended.
export function criteriaFromBody(body) {
  const out = []
  let open = null, blank = false
  for (const line of withoutHidden(body).split('\n')) {
    const m = /^[ \t]?[-*+][ \t]+\[[ xX]\][ \t]+(\S.*)$/.exec(line)
    if (line.trim() === '') { blank = true; continue }
    // a heading indented two or more spaces sits inside the item (its content offset); at 0-1 it starts a new block
    const ends = /^[ \t]{0,1}#{1,6}[ \t]/.test(line) || /^[ \t]{0,3}>/.test(line) || /^[ \t]?[-*+][ \t]/.test(line) || (blank && !/^(?: {2,}|\t)\S/.test(line))
    if (m) { open = [m[1]]; out.push(open) } else if (open && !ends) { open.push(line.trim()) } else { open = null }
    blank = false
  }
  return out.map((parts, i) => { const text = parts.join(' '); return { id: `c${i + 1}`, text, revision: criterionRevision(text) } })
}

// One definition of a valid manifest "criteria" list, used by the runner and by the coverage inventory so the inventory
// never promises a link the runner cannot use. `complete` marks criteria a check proves whole on an evidenceOnly entry.
export const validCriteria = list => Array.isArray(list) && list.length > 0 &&
  list.every(c => c && typeof c === 'object' && typeof c.id === 'string' && /^c[1-9]\d*$/.test(c.id) &&
    typeof c.revision === 'string' && /^[0-9a-f]{12}$/.test(c.revision) &&
    (c.complete === undefined || typeof c.complete === 'boolean')) && new Set(list.map(c => c.id)).size === list.length

export const PROD_ORIGIN = 'https://dazl.ai'
// Production is the canonical HTTPS origin only: the same host over http or on another port is not the production site.
export function environmentOf(baseUrl) {
  let url = null
  try { url = new URL(baseUrl) } catch { /* an unreadable URL is not prod */ }
  return { kind: url?.origin === PROD_ORIGIN ? 'prod' : 'staging', host: url?.host.toLowerCase() ?? '' }
}
// The commit the site itself says it serves, read over the network; null when it cannot be read or the reply came from
// somewhere else (a redirect is never followed). The deploy workflow's own smoke step reads the same field.
export async function observeRevision(baseUrl, fetchImpl = fetch, timeoutMs = 15_000) {
  try {
    const r = await fetchImpl(new URL('/api/health', baseUrl), { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' })
    if (r.redirected) return null
    const commit = r.ok ? (await r.json())?.commit : null
    return FULL_SHA.test(commit ?? '') ? commit : null
  } catch { return null }
}

// Receipts for one passing check. The site must have served the commit the check was given (`sha`, its SHA env) both before and
// after it ran, otherwise the check cannot be tied to one release and no receipt is made. `complete` is per criterion: on an evidenceOnly entry only a
// criterion the manifest marks complete is.
export function receiptsFor({ issue, check, checkDigest, criteria, evidenceOnly, base, sha, before, after, observedAt, runId, runUrl }) {
  if (!FULL_SHA.test(sha ?? '') || before !== sha || after !== sha) return []
  return criteria.map(criterion => buildScriptedReceipt({ issue, criterion, check, checkDigest, baseUrl: base, revision: after, complete: !evidenceOnly || criterion.complete === true, observedAt, runId, runUrl }))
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

// Reviewer receipts from GitHub comments: only a maintainer's comment counts, only on a line of the comment's own text (a quoted,
// fenced or commented example is someone citing the format), and the receipt must name the comment's own author. Scripted
// receipts never come from a comment: they come from the deploy run's own log (receiptsFromRunLog), the one scripted source.
export function receiptsFromComments(comments) {
  const out = []
  for (const c of Array.isArray(comments) ? comments : []) {
    if (typeof c?.body !== 'string' || !TRUSTED.has(c.author_association)) continue
    for (const m of needGate().ownText(c.body).matchAll(new RegExp(`^ {0,3}Proof receipt v${RECEIPT_VERSION}: (\\{.*\\})[ \\t]*$`, 'gm'))) {
      let r
      try { r = JSON.parse(m[1]) } catch { continue }
      if (r?.check?.kind === 'reviewer' && r.evidence?.reviewer === c.user?.login) out.push({ ...r, postedAt: c.created_at })
    }
  }
  return out
}

// The lines the acceptance step printed. `step` is that step's own record from the jobs API (started_at, completed_at): a line
// counts only when GitHub stamped it inside that window AND it follows a "##[group]Run" header that runs the acceptance runner,
// so output of an earlier or later step, or a line outside the step's recorded time, never supplies a receipt.
export function acceptanceOutput(log, step) {
  // When another recorded step starts in this step's last recorded second its lines cannot be told apart from ours by time, so
  // that second is left out rather than guessed.
  const from = Date.parse(step?.started_at), to = Date.parse(step?.completed_at) - (step?.sharedLastSecond ? 1000 : 0)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return []
  const out = []
  let inHeader = false, header = ''
  for (const raw of String(log ?? '').replace(/\r/g, '').split('\n')) {
    const stamped = /^(\S+Z) (.*)$/.exec(raw)
    if (!stamped) continue
    const at = Date.parse(stamped[1]), line = stamped[2]
    // the jobs API records whole seconds while the log is stamped to the tenth: a line counts through the step's last recorded second
    if (!(Math.floor(at / 1000) * 1000 >= from && Math.floor(at / 1000) * 1000 <= to)) { inHeader = false; header = ''; continue }
    if (line.startsWith('##[group]Run ')) { inHeader = true; header = line; continue }
    if (inHeader) { if (line.startsWith('##[endgroup]')) inHeader = false; else header += '\n' + line; continue }
    if (/ops\/acceptance\/run-batch\.mjs/.test(header)) out.push({ line, at: stamped[1] })
  }
  return out
}

// Scripted receipts are read from the job log of a finished production deploy run, fetched from GitHub by this tool: `run` is
// the run's own record and `log` its recorded output; each "Proof receipt v1: {...}" line must name that run. Log lines may
// carry GitHub's leading timestamp. A run's existence alone proves nothing; its own printed lines are the evidence.
// The run must have finished, and its acceptance step's own lines are what count; accepted receipts carry the line's own GitHub time.
export function receiptsFromRunLog(log, run, step) {
  const accepted = [], unverified = []
  if (!run || run.status !== 'completed' || !/(^|\/)prod-deploy\.yml$/.test(run.path ?? '') || !Number.isFinite(Date.parse(run.updated_at))) return { accepted, unverified, run: null }
  for (const { line, at } of acceptanceOutput(log, step)) {
    const m = new RegExp(`^Proof receipt v${RECEIPT_VERSION}: (\\{.*\\})\\s*$`).exec(line)
    if (!m) continue
    let r
    try { r = JSON.parse(m[1]) } catch { continue }
    // the source time is GitHub's stamp on the line itself; an observation outside the step's window or after its own line is contradictory
    const seen = Date.parse(r?.observedAt)
    const coherent = seen >= Date.parse(step.started_at) && seen <= Date.parse(at)
    ;(r?.check?.kind === 'scripted' && String(r.evidence?.runId) === String(run.id) && r.evidence.runUrl === run.html_url && coherent ? accepted.push({ ...r, postedAt: at }) : unverified.push(r))
  }
  return { accepted, unverified, run }
}

// The run's own record, the `deploy` job of that run's own attempt (GitHub's attempt-specific jobs endpoint), its "Scripted
// acceptance" step record and the job log, read from GitHub. Throws when unreadable; `step` is null when there is no finished step.
export const DEPLOY_JOB = 'deploy'
export function loadRun(repo, runId, ghApi) {
  const run = JSON.parse(ghApi(`repos/${repo}/actions/runs/${runId}`))
  if (String(run?.id) !== String(runId)) throw new Error(`run ${runId}: GitHub returned another run`)
  const jobs = JSON.parse(ghApi(`repos/${repo}/actions/runs/${runId}/attempts/${run.run_attempt}/jobs`)).jobs ?? []
  const job = jobs.find(j => j?.name === DEPLOY_JOB && String(j.run_id) === String(run.id))
  const found = (job?.steps ?? []).find(st => /^Scripted acceptance/.test(st?.name ?? '') && ['success', 'failure'].includes(st.conclusion)) ?? null
  const shared = found && (job.steps).some(st => st !== found && Date.parse(st.started_at) === Date.parse(found.completed_at))
  const step = found && (shared ? { ...found, sharedLastSecond: true } : found)
  return { run, step, log: step ? ghApi(`repos/${repo}/actions/jobs/${job.id}/logs`) : '' }
}

// created_at of the last "reopened" event; null when there is none; undefined when the history was not read or is malformed.
export function lastReopened(events) {
  if (!Array.isArray(events)) return undefined
  if (events.some(e => !e || typeof e !== 'object' || typeof e.event !== 'string' || !Number.isFinite(Date.parse(e.created_at)))) return undefined
  return events.filter(e => e.event === 'reopened').map(e => e.created_at).sort().pop() ?? null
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
  if (typeof r.revision !== 'string') return ['incomplete: revision must be a string']
  const live = r.environment?.kind === 'prod'
  const repo = r.environment?.kind === 'repo'
  need(['prod', 'staging', 'repo'].includes(r.environment?.kind), 'environment')
  need(FULL_SHA.test(r.revision ?? ''), 'full 40-character revision')
  need(Number.isFinite(Date.parse(r.observedAt)), 'observedAt time')
  need(Number.isFinite(Date.parse(r.postedAt)) && Date.parse(r.observedAt) <= Date.parse(r.postedAt), 'source time no earlier than the observation')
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
  if (repo && ctx.noDeploy && !ctx.onMain.has(r.revision)) why.push('wrong revision: not verified to be on main')
  if (live && ctx.noDeploy) why.push(`wrong environment: a ${NO_DEPLOY_LABEL} issue closes on a repo check`)
  if (ctx.lastReopenedAt === undefined || (ctx.lastReopenedAt !== null && !Number.isFinite(Date.parse(ctx.lastReopenedAt)))) why.push('unread: the issue\'s reopen history was not read')
  else if (ctx.lastReopenedAt && (Date.parse(r.observedAt) <= Date.parse(ctx.lastReopenedAt) || Date.parse(r.postedAt) <= Date.parse(ctx.lastReopenedAt))) why.push(`pre-reopen: observed before the issue was reopened (${ctx.lastReopenedAt})`)
  return why
}

// ready: every criterion has an eligible receipt. partial: some do. blocked: none do, or the issue lists no criteria.
export function reportIssue({ issue, labels = [], receipts = [], deployed = null, onMain = new Set(), lastReopenedAt, named = null }) {
  const criteria = criteriaFromBody(issue.body)
  const noDeploy = labels.map(l => String(l).toLowerCase()).includes(NO_DEPLOY_LABEL)
  const ctx = { issue: issue.number, criteria, deployed, onMain, noDeploy, lastReopenedAt }
  const per = criteria.map(c => {
    const rejected = [], ok = []
    for (const r of receipts) {
      if (r?.issue === issue.number && r?.criterion?.id !== c.id) continue
      const why = rejections(r, ctx)
      if (why.length === 0) ok.push(r); else if (r?.issue === issue.number) rejected.push({ check: r?.check?.id ?? null, reasons: why })
    }
    return { c, ok, rejected }
  })
  // A no-deploy issue closes at ONE main commit, so ready never mixes commits. The commit counted is the one a draft names when
  // exactly one fully covered commit matches its prefix; otherwise the one covering most criteria (a tie falls to the larger hash,
  // an arbitrary but stable choice that says nothing about which commit is newer). A prefix matching several covered commits is
  // `ambiguous` and no draft is released on it.
  let anchor = deployed, ambiguous = false
  if (noDeploy) {
    const seen = new Map()
    for (const { ok } of per) for (const rev of new Set(ok.map(r => r.revision))) seen.set(rev, (seen.get(rev) ?? 0) + 1)
    const best = [...seen].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))
    // a draft naming exactly one commit that covers every criterion is judged at that commit; mixed coverage never adds up
    const whole = best.filter(([rev, n]) => n === per.length && named && rev.startsWith(named))
    anchor = (whole.length === 1 ? whole[0] : best[0])?.[0] ?? null
    ambiguous = whole.length > 1
  }
  const rows = per.map(({ c, ok, rejected }) => {
    const eligible = noDeploy ? ok.find(r => r.revision === anchor) ?? null : ok[0] ?? null
    if (noDeploy) for (const r of ok) if (r.revision !== anchor) rejected.push({ check: r.check?.id ?? null, reasons: [`wrong revision: ${r.revision.slice(0, 8)} is not the one main commit ${String(anchor).slice(0, 8)} the issue is verified at`] })
    return { id: c.id, revision: c.revision, text: c.text, state: eligible ? 'verified' : 'missing', receipt: eligible, rejected }
  })
  const unlinked = receipts.filter(r => rejections(r, ctx).some(x => x.startsWith('unlinked')))
    .map(r => ({ check: r?.check?.id ?? null, reasons: rejections(r, ctx) }))
  const verified = rows.filter(r => r.state === 'verified').length
  const status = rows.length === 0 ? 'blocked' : verified === rows.length ? 'ready' : verified > 0 ? 'partial' : 'blocked'
  return {
    issue: issue.number, status, verified, criteria: rows.length, noDeploy, ambiguous, revision: anchor ?? null,
    missing: rows.filter(r => r.state === 'missing').map(r => r.id),
    ...(rows.length === 0 ? { reason: 'the issue lists no "- [ ]" acceptance criteria' } : {}),
    rows, unlinked,
  }
}

// Why the existing close comment cannot be released with this report; null when it can. Its PASS line must name the commit
// the receipts were verified at (a prefix of it): a draft written for another commit is not this issue's proof.
export function draftProblem(draft, report) {
  if (typeof draft !== 'string') return 'no draft'
  const re = report.noDeploy ? needGate().REPO_PASS_RE : needGate().PASS_RE
  // the real close gate's own content check (PASS line, maintainer, evidence beside it), as it will read the posted comment
  const bad = needGate().passProblem({ body: draft, author_association: 'OWNER' }, null, re)
  if (bad) return `the real close gate would refuse the draft: ${bad}`
  if (!report.revision) return 'no verified revision to compare the draft with'
  if (report.ambiguous) return 'the draft\'s commit prefix matches more than one fully verified commit; name more of the hash'
  const named = re.exec(needGate().ownText(draft))[1]
  if (!report.revision.startsWith(named)) return `the draft names ${named}, not the verified ${report.revision.slice(0, 12)}`
  return null
}

// Gate in front of the existing close comment. `draft` is the comment text the caller already has; this never writes
// one. Shadow keeps today's behaviour and only reports what enforce would do; enforce releases the draft only when every
// criterion is verified and the draft names the verified revision.
export function prepareClose({ report, draft, mode = 'shadow' }) {
  if (mode !== 'shadow' && mode !== 'enforce') throw new Error(`unknown mode ${mode}`)
  const problem = typeof draft === 'string' ? draftProblem(draft, report) : null
  const wouldBlock = report.status !== 'ready' || problem !== null
  const base = { mode, status: report.status, missing: report.missing, wouldBlock, ...(problem ? { draftProblem: problem } : {}) }
  return mode === 'shadow' ? { ...base, draft } : { ...base, draft: wouldBlock ? null : draft }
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

export const ghApiCli = path => {
  const r = spawnSync('gh', ['api', ...(/\/(events|comments)$/.test(path) ? ['--paginate', '--slurp'] : []), path], { encoding: 'utf8', maxBuffer: 256 * 2 ** 20, timeout: 120_000 })
  if (r.status !== 0) throw new Error(`gh api ${path}: ${(r.stderr || r.error?.message || '').trim().slice(0, 200)}`)
  return r.stdout
}
const pages = text => { const v = JSON.parse(text); return Array.isArray(v) && v.every(Array.isArray) ? v.flat() : v }

// The whole report, with every input fetched from its source (`ghApi` for GitHub, `observe` for the site). Returns
// { code, out }; `out.sources` says what each part of the verdict was bound to.
export async function buildReport({ repo, number, runIds = [], health = null, mode = 'shadow', draft = null }, { ghApi = ghApiCli, observe = observeRevision } = {}) {
  const issue = JSON.parse(ghApi(`repos/${repo}/issues/${number}`))
  if (issue?.number !== number || issue.pull_request) throw new Error(`#${number} is not an issue of ${repo}`)
  let events, comments
  try { events = pages(ghApi(`repos/${repo}/issues/${number}/events`)); comments = pages(ghApi(`repos/${repo}/issues/${number}/comments`)) } catch { events = undefined; comments = [] }
  const receipts = receiptsFromComments(comments), runs = [], unverified = []
  for (const id of runIds) {
    const { run, log, step } = loadRun(repo, id, ghApi)
    const got = receiptsFromRunLog(log, run, step)
    receipts.push(...got.accepted); unverified.push(...got.unverified)
    runs.push({ id: run.id, url: run.html_url, verified: got.run !== null, receipts: got.accepted.length })
  }
  if (health && new URL(health).origin !== PROD_ORIGIN) throw new Error(`--health must be ${PROD_ORIGIN}`)
  const deployed = health ? await observe(health) : null
  // a no-deploy receipt's revision counts only when GitHub says it is on main (the revision is an ancestor of, or is, main)
  const onMain = new Set()
  for (const rev of new Set(receipts.filter(r => r?.environment?.kind === 'repo' && typeof r.revision === 'string' && FULL_SHA.test(r.revision)).map(r => r.revision))) {
    try { if (['identical', 'ahead'].includes(JSON.parse(ghApi(`repos/${repo}/compare/${rev}...main`)).status)) onMain.add(rev) } catch { /* unverifiable: not on main */ }
  }
  const cutoff = lastReopened(events)
  const named = typeof draft === 'string' ? needGate().REPO_PASS_RE.exec(needGate().ownText(draft))?.[1] ?? null : null
  const report = reportIssue({ issue, labels: (issue.labels ?? []).map(l => typeof l === 'string' ? l : l?.name), receipts, deployed, onMain, lastReopenedAt: cutoff, named })
  const close = prepareClose({ report, draft, mode })
  return {
    code: mode === 'enforce' && close.wouldBlock ? 1 : 0,
    out: {
      mode, wouldBlock: close.wouldBlock, ...(close.draftProblem ? { draftProblem: close.draftProblem } : {}), ...describe(report, unverified),
      sources: { issue: `${repo}#${number}`, reopen: cutoff === undefined ? 'unread' : { events: events.length, cutoff }, deployed: health ? { site: health, commit: deployed } : null, onMain: [...onMain], runs },
      ...(mode === 'enforce' ? { draft: close.draft } : {}),
    },
  }
}

async function main(argv) {
  const [cmd, number, ...rest] = argv
  const all = name => rest.flatMap((a, i) => a === `--${name}` ? [rest[i + 1]] : [])
  const opt = name => all(name)[0] ?? null
  if (cmd !== 'report' || !/^[1-9]\d*$/.test(number ?? '') || !/^[\w.-]+\/[\w.-]+$/.test(opt('repo') ?? '')) { console.error('usage: receipts.mjs report <issue-number> --repo <owner/repo> [options]'); return 2 }
  const mode = opt('mode') ?? 'shadow'
  if (mode === 'enforce' && !opt('draft')) { console.error('enforce needs --draft <file>: the close comment to release'); return 2 }
  try {
    const { code, out } = await buildReport({ repo: opt('repo'), number: Number(number), runIds: all('run-id'), health: opt('health'), mode, draft: opt('draft') ? readFileSync(opt('draft'), 'utf8') : null })
    console.log(JSON.stringify(out, null, 2))
    return code
  } catch (e) { console.error(String(e?.message ?? e)); return 2 }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)))
