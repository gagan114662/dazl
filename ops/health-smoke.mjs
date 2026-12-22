#!/usr/bin/env node
// The one verdict on an /api/health answer, shared by the deploys, the release workflow and the acceptance checks: healthy
// is HTTP 200 with ok: true, and the commit (and instance) asked for. Anything else is refused, with the reason.
// Usage: health-smoke.mjs <base url> <commit> [timeout ms] [--instance <id>]   one GET; exit 0 only when healthy
//        health-smoke.mjs --judge ready|identity    judge "<body>\n<status>" from stdin and print "<commit> <instance>",
//                                                   "- -" when refused; identity reports even an unhealthy build
import { readFileSync, realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

// The one readiness rule, version 1 of ops/health-judge-vectors.json. Every reader that decides ready or not imports this file or is
// handed it packaged beside it (the uptime probe's installer, the staging fixture, the off-host Lambda's embedded copy); each keeps
// its own transport, alerts and expected-identity checks.
export const JUDGE_VERSION = 1
export const isMap = v => v !== null && typeof v === 'object' && !Array.isArray(v)
export const isReady = (code, b) => code === 200 && isMap(b) && b.ok === true && typeof b.commit === 'string' && /^[0-9a-f]{40}$/.test(b.commit)

export function verdict(status, body, { commit, instance } = {}) {
  if (!isMap(body)) return `HTTP ${status}, body is not a JSON object`
  if (commit && body.commit !== commit) return `serves commit ${JSON.stringify(body.commit ?? null)}, expected ${commit}`
  if (instance && body.instance !== instance) return `serves instance ${JSON.stringify(body.instance ?? null)}, expected ${instance}`
  if (status !== 200 || body.ok !== true) {
    const down = Object.entries(body.checks ?? {}).filter(([, c]) => c && c.ok === false).map(([k]) => k)
    return `HTTP ${status}, not ok${down.length ? ` (${down.join(', ')} not answering)` : ''}`
  }
  if (!isReady(status, body)) return `no full commit in the answer: ${JSON.stringify(body.commit ?? null)}`
  return null
}

async function main(argv) {
  if (argv[0] === '--judge') {
    const text = readFileSync(0, 'utf8').replace(/\n+$/, '')
    const at = text.lastIndexOf('\n')
    let body = null
    try { body = JSON.parse(text.slice(0, at)) } catch { /* not JSON: nothing to report */ }
    const refused = argv[1] === 'ready' && verdict(Number(text.slice(at + 1)), body)
    console.log(`${(!refused && body?.commit) || '-'} ${(!refused && body?.instance) || '-'}`)
    return
  }
  const i = argv.indexOf('--instance')
  const instance = i < 0 ? undefined : argv.splice(i, 2)[1]
  const [base, commit, timeoutMs = '5000'] = argv
  if (!base || !commit) { console.error('usage: health-smoke.mjs <base url> <commit> [timeout ms] [--instance <id>]'); process.exit(2) }
  const no = (why) => { console.error(`health-smoke: ${why}`); process.exit(1) }
  let res, body = null
  try { res = await fetch(new URL('/api/health', base), { signal: AbortSignal.timeout(Number(timeoutMs)), cache: 'no-store', redirect: 'manual' }) }
  catch (e) { no(`not reachable (${e?.name ?? 'error'})`) }
  try { body = await res.json() } catch { /* told by the verdict */ }
  const refused = verdict(res.status, body, { commit, instance })
  if (refused) no(refused)
  console.log(`health-smoke: ok, commit ${commit}`)
}

// realpath: run through a symlinked folder, a plain path comparison would skip main() and exit 0, a false pass.
// Keep the CLI promise off module evaluation so Node 22's CommonJS probe can load the synchronous predicate.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void main(process.argv.slice(2))
