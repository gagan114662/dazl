#!/usr/bin/env node
// Read-only planning report. From repo root, pass one release manifest and the full GitHub issue list:
// gh issue list --state open --limit 1000 --json number | node ops/acceptance/coverage.mjs <manifest.json>
// This never executes a check, evaluates its correctness, marks an issue passed or changes GitHub.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { validCriteria } from './receipt-writer.mjs'

export function inventory(issues, manifest) {
  if (!Array.isArray(issues) || !Array.isArray(manifest)) throw new Error('Expected two arrays')
  const open = new Set()
  for (const row of issues) {
    const id = row?.number ?? row?.issue_number
    if (!Number.isSafeInteger(id) || id < 1 || row.pull_request || (row.state && row.state.toLowerCase() !== 'open')) {
      throw new Error('Expected open issues only')
    }
    if (open.has(id)) throw new Error('Duplicate issue #' + id)
    open.add(id)
  }
  const checks = new Map()
  const criterionLinked = []
  for (const entry of manifest) {
    const id = entry?.issue
    if (!Number.isSafeInteger(id) || id < 1 || typeof entry.check !== 'string' || !entry.check.trim() ||
        (entry.evidenceOnly !== undefined && typeof entry.evidenceOnly !== 'boolean') ||
        (entry.criteria !== undefined && !validCriteria(entry.criteria))) {
      throw new Error('Invalid check entry')
    }
    if (checks.has(id)) throw new Error('Duplicate check for #' + id)
    checks.set(id, entry.evidenceOnly ? 'supportingOnly' : 'declaredComplete')
    if (entry.criteria !== undefined) criterionLinked.push(id)
  }
  // Entries whose check declares the criteria it covers can produce per-criterion receipts (receipt-writer.mjs); the rest cannot.
  const report = { open: open.size, noEntry: [], supportingOnly: [], declaredComplete: [], outsideOpenList: [], criterionLinked }
  for (const id of open) report[checks.get(id) ?? 'noEntry'].push(id)
  for (const id of checks.keys()) if (!open.has(id)) report.outsideOpenList.push(id)
  return report
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'))
  const issues = JSON.parse(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(inventory(issues, manifest), null, 2))
}
