#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const crmJobs = new Set(['crm-sandbox-preflight', 'crm-sandbox-acceptance'])
function crmPrRunId(repo, head, check) {
  if (!repo || !crmJobs.has(check.name) || check.head_sha !== head || check.status !== 'completed' || check.conclusion !== 'skipped') return null
  const prefix = `https://github.com/${repo}/actions/runs/`
  if (!check.details_url?.startsWith(prefix)) return null
  const match = /^(\d+)\/job\/(\d+)$/.exec(check.details_url.slice(prefix.length))
  return match?.[2] === String(check.id) ? match[1] : null
}

export function audit({ head, required, expected, checks, statuses, staleChecks = [], staleStatuses = [], repo, tier, runs = new Map() }) {
  const observations = [
    ...checks.map(c => {
      const id = tier === 'draft' || tier === 'ready' ? crmPrRunId(repo, head, c) : null
      const run = runs.get(id)
      // GitHub may omit the PR list. The event, head and check suite prove this exact job ran under PR conditions.
      const plannedSkip = id !== null && String(run?.id) === id && run?.head_sha === head && run.event === 'pull_request' &&
        run.path === '.github/workflows/acceptance-gate.yml' && c.check_suite?.id != null && run.check_suite_id === c.check_suite.id
      return { name: c.name, sha: c.head_sha, app: c.app?.id, state: c.status === 'completed' ? c.conclusion : c.status, id: c.id, plannedSkip }
    }),
    ...statuses.map(s => ({ name: s.context, sha: s.sha, app: null, state: s.state, id: s.id })),
  ]
  const stale = [
    ...staleChecks.map(c => ({ name: c.name, app: c.app?.id, sha: c.head_sha })),
    ...staleStatuses.map(s => ({ name: s.context, app: null, sha: s.sha })),
  ]
  const identities = new Map()
  for (const r of required) identities.set(`${r.context}:${r.app_id ?? '*'}`, { name: r.context, app: r.app_id ?? null, required: true })
  for (const name of expected) if (![...identities.values()].some(i => i.name === name)) identities.set(`${name}:*`, { name, app: null, required: false })
  return [...identities.values()].map(identity => {
    const matching = observations.filter(o => o.name === identity.name && o.sha === head && (identity.app === null || identity.app === o.app)).sort((a, b) => b.id - a.id)
    const current = matching[0]
    const sources = new Set(matching.map(o => o.app ?? 'status'))
    const prior = stale.some(o => o.name === identity.name && o.sha !== head && (identity.app === null || identity.app === o.app))
    const result = sources.size > 1 ? 'ambiguous identity' : current ? (current.plannedSkip ? 'skipped as planned' : current.state === 'skipped' || current.state === 'neutral' ? 'unexpectedly skipped' : current.state || 'not run') : prior ? 'stale' : 'missing or not run'
    return { ...identity, result, observed: current?.state ?? null }
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const [repo, branch, base, head, tier, reference, staleHead] = process.argv.slice(2)
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !branch || !/^[0-9a-f]{40}$/.test(head ?? '') || !/^[0-9a-f]{40}$/.test(base ?? '') || !['draft', 'ready', 'merge-group'].includes(tier) || !reference || (staleHead && !/^[0-9a-f]{40}$/.test(staleHead))) throw new Error('usage: ci-coverage-audit.mjs owner/repo base-branch base-sha head-sha draft|ready|merge-group PR-number|queue-ref [stale-sha]')
    const api = path => JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', path], { encoding: 'utf8' }))
    const root = `/repos/${repo}`
    if (tier === 'merge-group') {
      if (!reference.startsWith(`gh-readonly-queue/${branch}/`)) throw new Error('expected the current merge queue ref')
      const ref = api(`${root}/git/ref/heads/${reference.split('/').map(encodeURIComponent).join('/')}`)[0]
      if (ref.object?.sha !== head) throw new Error('merge group ref no longer names this head')
    } else {
      if (!/^[1-9][0-9]*$/.test(reference)) throw new Error('expected a pull request number')
      const pr = api(`${root}/pulls/${reference}`)[0]
      const full = !pr.draft || pr.labels.some(label => ['ready-to-merge', 'quest-approved'].includes(label.name))
      if (pr.state !== 'open' || pr.head.sha !== head || pr.base.sha !== base || pr.base.ref !== branch || (tier === 'ready') !== full) throw new Error('pull request head, base, state or tier no longer matches')
    }
    const protection = api(`${root}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`)[0]
    const rules = api(`${root}/rules/branches/${encodeURIComponent(branch)}?per_page=100`).flat()
    const required = (protection.checks ?? []).map(check => ({ ...check, app_id: check.app_id === -1 ? null : check.app_id }))
    for (const context of protection.contexts ?? []) if (!required.some(check => check.context === context)) required.push({ context, app_id: null })
    for (const rule of rules) if (rule.type === 'required_status_checks') for (const check of rule.parameters.required_status_checks) required.push({ context: check.context, app_id: check.integration_id === -1 ? null : check.integration_id ?? null })
    const read = sha => ({
      checks: api(`${root}/commits/${sha}/check-runs?per_page=100`).flatMap(p => p.check_runs),
      statuses: api(`${root}/commits/${sha}/statuses?per_page=100`).flat().map(s => ({ ...s, sha })),
    })
    const current = read(head)
    const previous = staleHead ? read(staleHead) : { checks: [], statuses: [] }
    const coverage = JSON.parse(execFileSync(process.execPath, ['.github/scripts/ci-coverage-plan.mjs', base, head], { encoding: 'utf8' }))
    const expected = ['fast-pr', ...(coverage.team.run || tier === 'merge-group' ? ['team-journey'] : []), ...((coverage.backup.run || tier === 'merge-group') && tier !== 'draft' ? ['backup-tests'] : [])]
    if (tier === 'merge-group') expected.splice(expected.indexOf('fast-pr'), 1)
    const runs = new Map()
    if (tier !== 'merge-group') {
      const ids = new Set(current.checks.map((check) => crmPrRunId(repo, head, check)).filter(Boolean))
      for (const id of ids) {
        try { runs.set(id, api(`${root}/actions/runs/${id}`)[0]) }
        catch { console.warn(`Could not verify the workflow event for run ${id}; its CRM skips are not waived.`) }
      }
    }
    const rows = audit({ head, required, expected, ...current, staleChecks: previous.checks, staleStatuses: previous.statuses, repo, tier, runs })
    const deferred = [
      ...(!coverage.team.run && tier !== 'merge-group' ? [{ name: 'team-journey', reason: 'No Team or shared path selected.' }] : []),
      ...(!coverage.backup.run && tier !== 'merge-group' ? [{ name: 'backup-tests', reason: 'No backup or shared path selected.' }] : tier === 'draft' ? [{ name: 'backup-tests', reason: 'Backup tests are deferred for this draft.' }] : []),
    ]
    const deferredRows = audit({ head, required: [], expected: deferred.map(item => item.name), ...current, staleChecks: previous.checks, staleStatuses: previous.statuses }).map(row => ({
      ...row,
      reason: deferred.find(item => item.name === row.name).reason,
      result: row.result === 'unexpectedly skipped' ? 'skipped as planned' : row.result === 'missing or not run' ? 'not run' : row.result,
    }))
    console.log(JSON.stringify({ version: 1, repo, branch, head, tier, reference, coverage, rows, deferred: deferredRows }, null, 2))
    if (rows.some(r => r.result !== 'success' && r.result !== 'skipped as planned')) process.exitCode = 1
  } catch (error) {
    console.error(`CI coverage audit could not establish the hosted contract: ${error.message}`)
    process.exitCode = 2
  }
}
