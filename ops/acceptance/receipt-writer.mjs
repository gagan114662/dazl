// What the deploy's acceptance runner and the coverage inventory need to write and validate receipts. It imports nothing from the
// checkout's .github tree, so it loads wherever ops/ does; the issue report (receipts.mjs) re-exports it.
export const RECEIPT_VERSION = 1
const FULL_SHA = /^[0-9a-f]{40}$/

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

