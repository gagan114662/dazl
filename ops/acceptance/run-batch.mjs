#!/usr/bin/env node
// Gate 4 scripted acceptance (Hermes-PC review of #1298, fix A2). Runs each issue's OWN check against a deployed base URL.
// usage: node ops/acceptance/run-batch.mjs <manifest.json> <base-url> <sha> [--receipts-out <file>]
// manifest: [{ "issue": 1116, "check": "ops/acceptance/checks/signup-hydrates.sh" }, ...]  (path relative to repo root)
// Use "evidenceOnly": true when a check verifies part of an issue. It still must pass, but cannot mark the issue passed.
// Each issue has one entry. Validate the entire manifest before running any check or reporting a PASS.
// An entry may add "criteria": [{ "id": "c1", "revision": "<12 hex>" }, ...] (ids and revisions from receipts.mjs's reading of the
// issue): each passing check then also yields one proof receipt per criterion (ops/acceptance/receipts.mjs), written to
// --receipts-out. Receipts never change a PASS line, the exit code or GitHub.
// Each check gets BASE_URL and SHA in its env; exit 0 = PASS, anything else (or a 120 s timeout) = FAIL.
// Prints "Quest live check (prod <sha>): PASS #N" ONLY for complete issue checks that passed; exits 1 if any check failed or
// the manifest is empty. Healthy pages never make a broken feature pass: page smoke is a separate step (A1).
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { buildScriptedReceipt } from './receipts.mjs'

const args = process.argv.slice(2)
const outAt = args.indexOf('--receipts-out')
const receiptsOut = outAt >= 0 ? args.splice(outAt, 2)[1] : null
const [manifestPath, base, sha] = args
if (!manifestPath || !base || !sha || (outAt >= 0 && !receiptsOut)) { console.error('usage: run-batch.mjs <manifest.json> <base-url> <sha> [--receipts-out <file>]'); process.exit(2) }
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
  if (criteria !== undefined && (!Array.isArray(criteria) || criteria.length === 0 ||
      criteria.some(c => !c || typeof c.id !== 'string' || !c.id || typeof c.revision !== 'string' || !c.revision))) {
    refuseManifest(`#${issue}: criteria must be a non-empty list of { id, revision }`)
  }
  seenIssues.add(issue)
}

let failed = 0
let complete = 0
let supporting = 0
const receipts = []
for (const { issue, check, evidenceOnly, criteria } of list) {
  const r = spawnSync(check.endsWith('.mjs') ? process.execPath : 'bash', [check], {
    env: { ...process.env, BASE_URL: base, SHA: sha }, encoding: 'utf8', timeout: 120_000,
  })
  const lines = [r.stdout, r.stderr].flatMap(stream => (stream || '').trim().split(/\r?\n/)).filter(Boolean)
  const fails = lines.filter(line => /^\s*FAIL\b/.test(line))
  const tail = lines.slice(-3).join(' | ')
  if (r.status === 0 && !r.error && !fails.length) {
    if (evidenceOnly) supporting++
    else complete++
    if (criteria) {
      const checkDigest = createHash('sha256').update(readFileSync(check)).digest('hex')
      const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = process.env
      const runUrl = server && repo && runId ? `${server}/${repo}/actions/runs/${runId}` : null
      for (const criterion of criteria) {
        receipts.push(buildScriptedReceipt({ issue, criterion, check, checkDigest, baseUrl: base, sha, evidenceOnly: evidenceOnly === true, observedAt: new Date().toISOString(), runId, runUrl }))
      }
    }
    const prefix = evidenceOnly === true ? `Supporting evidence (prod ${sha}):` : `Quest live check (prod ${sha}): PASS`
    console.log(`${prefix} #${issue}  ${tail}`)
  } else {
    failed++
    // every FAIL line the check printed, not only its last three: a check reports each failed step on a line of its own
    console.log(`FAIL #${issue} (exit ${r.status ?? r.signal}): ${tail}`)
    for (const l of fails) console.log(`  #${issue} ${l}`)
  }
}
if (receiptsOut) writeFileSync(receiptsOut, JSON.stringify(receipts, null, 2) + '\n')
const tally = (n, kind) => `${n} ${kind} check${n === 1 ? "" : "s"} passed`
console.log(`${tally(complete, "complete")}, ${tally(supporting, "supporting")}, ${failed} failed`)
process.exit(failed ? 1 : 0)
