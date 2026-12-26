import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const trusted = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])
const verdict = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'])

export function mergeReviewedPull(repo, number, head, github) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^[1-9]\d*$/.test(number ?? '') || !/^[a-f0-9]{40}$/.test(head ?? '')) {
    throw new Error('Supply GH_REPO, a pull request number and the full approved head SHA.')
  }
  const path = `repos/${repo}/pulls/${number}`
  const pull = github('api', path)
  if (pull.state !== 'open' || pull.draft !== false || pull.base?.ref !== 'main' || pull.head?.sha !== head || pull.auto_merge !== null) {
    throw new Error('The exact requested head must be open, ready for review, targeted at main, and have auto-merge off.')
  }
  if (pull.mergeable_state !== 'clean' || pull.mergeable !== true) {
    throw new Error('GitHub does not report this head ready to merge.')
  }
  const checks = github('pr', 'checks', number, '--repo', repo, '--json', 'bucket')
  if (!checks.some(check => check.bucket === 'pass') || checks.some(check => !['pass', 'skipping'].includes(check.bucket))) {
    throw new Error('The pull request checks are not green.')
  }
  const commits = github('api', '--paginate', '--slurp', `${path}/commits`).flat()
  if (!pull.user?.id || !commits.some(commit => commit.sha === head)) {
    throw new Error('Unable to verify the pull request author and commits for this head.')
  }
  const contributors = new Set([pull.user.id, ...commits.flatMap(commit => [commit.author?.id, commit.committer?.id])])
  const reviews = github('api', '--paginate', '--slurp', `${path}/reviews`).flat()
  const latest = new Map()
  // The REST list is chronological. Discussion comments do not replace a reviewer's decision.
  for (const review of reviews) {
    if (review.user?.type === 'User' && trusted.has(review.author_association) && verdict.has(review.state)) latest.set(review.user.id, review)
  }
  const decisions = [...latest.values()]
  if (decisions.some(review => review.state === 'CHANGES_REQUESTED') || !decisions.some(review => review.user.id && !contributors.has(review.user.id) && review.state === 'APPROVED' && review.commit_id === head)) {
    throw new Error('No current independent approval for this exact head, or changes remain requested.')
  }
  // GitHub checks the expected head and branch rules at the write. Never arm auto-merge or enqueue a different head.
  const result = github('api', '--method', 'PUT', `${path}/merge`, '-f', `sha=${head}`, '-f', 'merge_method=merge')
  if (result.merged !== true) throw new Error('GitHub did not merge the requested head.')
  return result.sha
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const github = (...args) => {
    try {
      return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
    } catch {
      throw new Error(`GitHub ${args[0]} request failed. No successful merge was confirmed.`)
    }
  }
  try {
    console.log(`Merged commit: ${mergeReviewedPull(process.env.GH_REPO, process.argv[2], process.argv[3], github)}`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
