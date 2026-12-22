import { readFileSync } from 'node:fs'

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const [event, main, expectedBase, expectedCandidate] = process.argv.slice(2)
try {
  const payload = JSON.parse(readFileSync(event, 'utf8'))
  const pr = payload.pull_request ?? payload
  const candidate = pr.head?.sha
  const pinned = expectedBase !== undefined || expectedCandidate !== undefined
  if (pr.state !== 'open' || pr.base?.ref !== 'main' || !sha(main) || !sha(candidate) || main === candidate ||
      (pinned && (expectedBase !== main || expectedCandidate !== candidate))) {
    throw new Error('matched staging needs distinct full SHAs for main and an open pull request; refresh the plan if either moved')
  }
  console.log('matrix=' + JSON.stringify({ include: [{ side: 'base', commit: main }, { side: 'candidate', commit: candidate }] }))
} catch (error) {
  console.error(error instanceof SyntaxError ? 'invalid pull request metadata' : error.message)
  process.exitCode = 1
}
