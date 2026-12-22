import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)

function historyPair(base, candidate) {
  if (!sha(base) || !sha(candidate) || base === candidate) {
    throw new Error('matched staging history needs two distinct full commit SHAs')
  }
  const history = execFileSync('git', ['rev-list', '--first-parent', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim().split('\n')
  const baseAt = history.indexOf(base)
  const candidateAt = history.indexOf(candidate)
  if (candidateAt < 0 || baseAt <= candidateAt) {
    throw new Error('matched staging history needs a baseline before the candidate in first-parent main history')
  }
  return [base, candidate]
}

function pullPair(event, main, expectedBase, expectedCandidate) {
  const payload = JSON.parse(readFileSync(event, 'utf8'))
  const pr = payload.pull_request ?? payload
  const candidate = pr.head?.sha
  const pinned = expectedBase !== undefined || expectedCandidate !== undefined
  if (pr.state !== 'open' || pr.base?.ref !== 'main' || !sha(main) || !sha(candidate) || main === candidate ||
      (pinned && (expectedBase !== main || expectedCandidate !== candidate))) {
    throw new Error('matched staging needs distinct full SHAs for main and an open pull request; refresh the plan if either moved')
  }
  return [main, candidate]
}

const args = process.argv.slice(2)
try {
  const [base, candidate] = args[0] === '--main-history' ? historyPair(...args.slice(1)) : pullPair(...args)
  console.log('matrix=' + JSON.stringify({ include: [{ side: 'base', commit: base }, { side: 'candidate', commit: candidate }] }))
} catch (error) {
  console.error(error instanceof SyntaxError ? 'invalid pull request metadata' : error.message)
  process.exitCode = 1
}
