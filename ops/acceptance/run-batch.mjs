#!/usr/bin/env node
// Gate 4 scripted acceptance (Hermes-PC review of #1298, fix A2). Runs each issue's OWN check against a deployed base URL.
// usage: node ops/acceptance/run-batch.mjs <manifest.json> <base-url> <sha> [--receipts-out <file>|-] [--receipts-budget-ms <n>]
// manifest: [{ "issue": 1116, "check": "ops/acceptance/checks/signup-hydrates.sh" }, ...]  (path relative to repo root)
// Use "evidenceOnly": true when a check verifies part of an issue. It still must pass, but cannot mark the issue passed.
// Each issue has one entry. Validate the entire manifest before running any check or reporting a PASS.
// An entry may add "criteria": [{ "id": "c1", "revision": "<12 hex>" }, ...] (ids and revisions from receipts.mjs's reading of the
// issue): each passing check then also yields one proof receipt per criterion (ops/acceptance/receipt-writer.mjs), written to
// --receipts-out ("-" prints them as "Proof receipt v1: {...}" log lines). Receipts never change a PASS line, the exit code or GitHub.
// Each check gets BASE_URL and SHA in its env; exit 0 = PASS, anything else (or a 120 s timeout) = FAIL.
// Prints "Quest live check (prod <sha>): PASS #N" ONLY for complete issue checks that passed; exits 1 if any check failed or
// the manifest is empty. Healthy pages never make a broken feature pass: page smoke is a separate step (A1).
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { observeRevision, receiptsFor, renderReceiptComment, validCriteria } from './receipt-writer.mjs'

const args = process.argv.slice(2)
const outAt = args.indexOf('--receipts-out')
const receiptsOut = outAt >= 0 ? args.splice(outAt, 2)[1] : null
// Receipt collection is shadow work: the site is read before and after each declared check and all of it together gets this
// much time (default 10 s, each read at most 3 s); once spent, entries get no receipts and a warning. It can never change a
// verdict, and a verdict line is printed before the after-read.
const budgetAt = args.indexOf('--receipts-budget-ms')
const budgetMs = budgetAt >= 0 ? Number(args.splice(budgetAt, 2)[1]) : 10_000
if (!Number.isFinite(budgetMs) || budgetMs < 0) { console.error('--receipts-budget-ms needs a number of milliseconds'); process.exit(2) }
let spentMs = 0   // time spent collecting receipts; the checks' own time does not count
const [manifestPath, base, sha] = args
if (!manifestPath || !base || !sha || (outAt >= 0 && !receiptsOut)) { console.error('usage: run-batch.mjs <manifest.json> <base-url> <sha> [--receipts-out <file>|-] [--receipts-budget-ms <n>]'); process.exit(2) }
let list
try { list = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch (e) { console.error(`bad manifest: ${e.message}`); process.exit(2) }
if (!Array.isArray(list) || list.length === 0) { console.error('FAIL: empty manifest, nothing proven'); process.exit(1) }

function refuseManifest(reason) {
  console.log(`FAIL ${reason}`)
  process.exit(1)
}

function isCheckFile(check) {
  if (typeof check !== 'string') return false
  try {
    return statSync(check).isFile()
  } catch {
    return false
  }
}

const seenIssues = new Set()
for (const [index, entry] of list.entries()) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    refuseManifest(`entry ${index + 1}: expected an object`)
  }
  const { issue, check, evidenceOnly, criteria } = entry
  if (!Number.isSafeInteger(issue) || issue < 1) refuseManifest(`entry ${index + 1}: invalid issue number`)
  if (seenIssues.has(issue)) refuseManifest(`#${issue}: duplicate issue`)
  if (!isCheckFile(check)) refuseManifest(`#${issue}: missing or invalid check`)
  if (evidenceOnly !== undefined && typeof evidenceOnly !== 'boolean') {
    refuseManifest(`#${issue}: evidenceOnly must be a boolean`)
  }
  if (criteria !== undefined && !validCriteria(criteria)) {
    refuseManifest(`#${issue}: criteria must be a non-empty list of { id: "c<N>", revision: <12 hex>, complete?: boolean }`)
  }
  seenIssues.add(issue)
}

// Why a check failed: every FAIL line it printed (one per failed step), and each error message with the lines under it,
// up to its stack. A stack's last lines alone name no reason. Bounded, so a check cannot flood the log.
const FAIL_LINE = /^\s*FAIL\b/
function reasons(lines) {
  const picked = []
  for (let i = 0; i < lines.length && picked.length < 30; i++) {
    if (FAIL_LINE.test(lines[i])) picked.push(lines[i])
    else if (/^\s*(?:Uncaught )?[A-Za-z]*Error\b/.test(lines[i])) {
      for (let j = i; j < lines.length && j < i + 8 && !/^\s+at /.test(lines[j]); j++, i = j - 1) if (lines[j].trim()) picked.push(lines[j])
    }
  }
  return picked.map(l => l.slice(0, 300))
}

let failed = 0
let complete = 0
let supporting = 0
const receipts = []
// Receipts are shadow evidence: reading the served commit or writing them can fail without changing a check's verdict.
async function observe() {
  const started = Date.now(), left = budgetMs - spentMs
  try { return left > 0 ? await observeRevision(base, fetch, Math.min(3_000, left)) : null } finally { spentMs += Date.now() - started }
}
function collect(issue, check, criteria, evidenceOnly, before, after) {
  try {
    if (!before || before !== sha || after !== sha) { console.log(`::warning::#${issue}: no receipts, ${base} did not serve the checked commit ${sha.slice(0, 8)} both before and after the check`); return }
    const checkDigest = createHash('sha256').update(readFileSync(check)).digest('hex')
    const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = process.env
    const runUrl = server && repo && runId ? `${server}/${repo}/actions/runs/${runId}` : null
    receipts.push(...receiptsFor({ issue, check, checkDigest, criteria, evidenceOnly, base, sha, before, after, observedAt: new Date().toISOString(), runId, runUrl }))
  } catch (e) { console.log(`::warning::#${issue}: no receipts (${String(e?.message ?? e).slice(0, 160)})`) }
}
for (const { issue, check, evidenceOnly, criteria } of list) {
  // nothing is read from the site unless the caller asked for receipts
  const before = criteria && receiptsOut ? await observe() : null
  const r = spawnSync(check.endsWith('.mjs') ? process.execPath : 'bash', [check], {
    env: { ...process.env, BASE_URL: base, SHA: sha }, encoding: 'utf8', timeout: 120_000,
  })
  const lines = [r.stdout, r.stderr, r.error?.message].flatMap(stream => (stream || '').trim().split(/\r?\n/)).filter(Boolean)
  const fails = lines.filter(line => FAIL_LINE.test(line))
  const tail = lines.slice(-3).join(' | ')
  if (r.status === 0 && !r.error && !fails.length) {
    if (evidenceOnly) supporting++
    else complete++
    // A pass on staging (or on a loopback service, as a disposable rehearsal runs it) must never print the line issues are closed on: only a check of the live site may.
    const prefix = /^https:\/\/staging\.|^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(base) ? `Staging check (${sha}): ok`
      : evidenceOnly === true ? `Supporting evidence (prod ${sha}):` : `Quest live check (prod ${sha}): PASS`
    console.log(`${prefix} #${issue}  ${tail}`)
    if (criteria && receiptsOut) collect(issue, check, criteria, evidenceOnly === true, before, await observe())
  } else {
    failed++
    console.log(`FAIL #${issue} (exit ${r.status ?? r.signal}): ${tail}`)
    for (const l of reasons(lines)) console.log(`  #${issue} ${l}`)
  }
}
if (receiptsOut === '-') for (const r of receipts) console.log(renderReceiptComment(r))
else if (receiptsOut) try { writeFileSync(receiptsOut, JSON.stringify(receipts, null, 2) + '\n') } catch (e) { console.log(`::warning::receipts not written (${String(e?.message ?? e).slice(0, 160)})`) }
const tally = (n, kind) => `${n} ${kind} check${n === 1 ? "" : "s"} passed`
console.log(`${tally(complete, "complete")}, ${tally(supporting, "supporting")}, ${failed} failed`)
process.exit(failed ? 1 : 0)
