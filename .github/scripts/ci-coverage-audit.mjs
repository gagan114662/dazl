#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export function audit({ head, required, expected, checks, statuses, staleChecks = [], staleStatuses = [] }) {
  const observations = [
    ...checks.map(c => ({ name: c.name, sha: c.head_sha, app: c.app?.id, state: c.status === 'completed' ? c.conclusion : c.status, id: c.id })),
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
    const result = sources.size > 1 ? 'ambiguous identity' : current ? (current.state === 'success' ? 'success' : current.state === 'skipped' || current.state === 'neutral' ? 'unexpectedly skipped' : current.state || 'not run') : prior ? 'stale' : 'missing or not run'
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
    const rows = audit({ head, required, expected, ...current, staleChecks: previous.checks, staleStatuses: previous.statuses })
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
    if (rows.some(r => r.result !== 'success')) process.exitCode = 1
  } catch (error) {
    console.error(`CI coverage audit could not establish the hosted contract: ${error.message}`)
    process.exitCode = 2
  }
}
