#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { declaredIssues, isTagTestPath, ISSUE_RE, main as runTags } from '../../web/scripts/gate-check.mjs'

const sha = (s) => /^[0-9a-f]{40}$/.test(s ?? '')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`)
const refs = (body) => [...(body ?? '').matchAll(/\brefs?\b\s*:?\s*(#[1-9]\d{0,6}\b(?:\s*(?:,|\/|&|and)?\s*#[1-9]\d{0,6}\b)*)/gi)]
  .flatMap((match) => [...match[1].matchAll(/#(\d+)/g)].map((m) => m[1]))
const tagPath = (path) => path.startsWith('web/') && isTagTestPath(path.slice(4))
const bodyKnown = (pr) => pr && (pr.body === null || typeof pr.body === 'string')

function api(path) {
  const repo = process.env.GITHUB_REPOSITORY
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw new Error('Missing repository identity')
  const res = spawnSync('gh', ['api', `repos/${repo}/${path}`], { encoding: 'utf8', timeout: 15_000 })
  if (res.status !== 0) throw new Error(`Could not read current GitHub metadata: ${path}`)
  return JSON.parse(res.stdout)
}

function inventory(tree) {
  const files = git('ls-tree', '-r', '-z', tree, '--', 'web/test/').split('\0').filter(Boolean).flatMap((entry) => {
    const tab = entry.indexOf('\t')
    const path = entry.slice(tab + 1)
    const [mode, type, id] = entry.slice(0, tab).split(' ')
    return tagPath(path) && type === 'blob' && mode.startsWith('100') ? [{ path, id }] : []
  })
  if (!files.length) return new Map()
  // Read tracked blobs in one batch; a large test tree must not launch one process per file.
  const blobs = execFileSync('git', ['cat-file', '--batch'], {
    input: files.map(({ id }) => id).join('\n') + '\n', maxBuffer: 64 * 1024 * 1024,
  })
  let offset = 0
  return new Map(files.map(({ path, id }) => {
    const end = blobs.indexOf(10, offset)
    const [oid, type, size] = blobs.toString('utf8', offset, end).split(' ')
    const next = end + 1 + Number(size)
    if (end < 0 || oid !== id || type !== 'blob' || !/^\d+$/.test(size) || blobs[next] !== 10) throw new Error(`Could not read test blob at ${tree}`)
    const tags = declaredIssues(blobs.toString('utf8', end + 1, next))
    offset = next + 1
    return [path, tags]
  }))
}

function scope() {
  const env = process.env
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  const pr = event.pull_request
  const previous = event.changes?.body
  const merge = env.GITHUB_SHA
  if (env.GITHUB_EVENT_NAME !== 'pull_request' || !sha(merge) || !bodyKnown(pr) || !Number.isSafeInteger(pr.number) || pr.number <= 0 ||
      (previous !== undefined && !bodyKnown({ body: previous?.from })) || !/^\d+$/.test(env.GITHUB_RUN_ID ?? '') || !/^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? '')) {
    throw new Error('Unknown pull request scope')
  }
  const [commit, base, head, ...extra] = git('rev-list', '--parents', '-1', 'HEAD').trim().split(' ')
  const current = api(`pulls/${pr.number}`)
  if (commit !== merge || !sha(base) || !sha(head) || extra.length || pr.head?.sha !== head ||
      current?.number !== pr.number || current.state !== 'open' || current.head?.sha !== head || current.base?.sha !== base ||
      !bodyKnown(current) || (current.body ?? '') !== (pr.body ?? '')) {
    throw new Error('Stale pull request scope: the checkout or current head, base or body does not match this run')
  }

  // Keep the prior references on a body edit, and inspect changed test files even without a reference.
  const referenced = [...new Set([...refs(pr.body), ...refs(previous?.from)])].sort()
  const changed = git('diff', '--name-only', '--no-renames', '-z', base, merge, '--', 'web/test/').split('\0').filter(tagPath)
  const reasons = new Map()
  const select = (n, reason) => reasons.set(n, [...(reasons.get(n) ?? []), reason])
  if (referenced.length || changed.length) {
    const before = inventory(base)
    const after = inventory(merge)
    const baseTags = new Set([...before.values()].flat())
    const headTags = new Set([...after.values()].flat())
    for (const n of referenced) {
      const issue = api(`issues/${n}`)
      if (String(issue?.number) !== n || !Array.isArray(issue.labels) || !issue.labels.every((label) => typeof label?.name === 'string')) {
        throw new Error(`Unknown issue metadata for #${n}`)
      }
      if (issue.labels.some(({ name }) => name === 'needs-tagged-tests')) select(n, 'issue metadata requires tagged tests')
      if (baseTags.has(n)) select(n, 'base tag for a referenced issue')
      if (headTags.has(n)) select(n, 'head tag for a referenced issue')
    }
    for (const path of changed) {
      for (const n of new Set([...(before.get(path) ?? []), ...(after.get(path) ?? [])])) {
        if (!(reasons.get(n) ?? []).includes('tag in a changed test file')) select(n, 'tag in a changed test file')
      }
    }
    for (const n of [...reasons.keys()].sort()) {
      console.log(`#${n}: ${reasons.get(n).join('; ')}`)
      if (!headTags.has(n)) throw new Error(`Missing tagged tests for #${n}: no matching tag remains at this revision`)
    }
  }
  const numbers = [...reasons.keys()].sort().join(',') || 'none'
  // The PR body and issue labels can change without changing the commit SHA. A different run or attempt must not lend evidence either.
  const revision = createHash('sha256').update(JSON.stringify([
    pr.number, base, head, merge, pr.body ?? '', previous?.from ?? '', [...reasons].sort(), env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT,
  ])).digest('hex')
  return { numbers, revision }
}

function worker(env) {
  if (!/^[0-9a-f]{64}$/.test(env.SCOPE_REVISION ?? '') || !sha(env.GITHUB_SHA) || git('rev-parse', 'HEAD').trim() !== env.GITHUB_SHA) {
    throw new Error('Worker has no valid scope or exact checkout')
  }
  const numbers = (env.SCOPE_NUMBERS ?? '').split(',')
  if (!numbers.every((n) => ISSUE_RE.test(n))) throw new Error('Worker has no selected issue list')
  if (runTags(numbers) !== 0) throw new Error('Selected tagged tests did not pass')
  output('revision', env.SCOPE_REVISION)
}

function verdict(env) {
  if (env.SCOPE_RESULT !== 'success') throw new Error('Unknown tagged-test coverage: scope did not succeed')
  const { numbers, revision } = scope()
  if (env.SCOPE_REVISION !== revision || env.SCOPE_NUMBERS !== numbers) throw new Error('Stale or missing tagged-test scope evidence')
  if (numbers === 'none') {
    if (env.WORKER_RESULT !== 'skipped' || env.WORKER_REVISION) throw new Error('Unexpected worker result for no-work scope')
    console.log('Tagged tests not required: the verified scope selected no issues.')
    return
  }
  if (env.WORKER_RESULT !== 'success') throw new Error(`Selected tagged-test worker did not pass (${env.WORKER_RESULT || 'no result'})`)
  if (env.WORKER_REVISION !== revision) throw new Error('Stale or missing tagged-test worker evidence')
  console.log(`Fresh tagged-test evidence passed for #${numbers.split(',').join(', #')}.`)
}

try {
  switch (process.argv[2]) {
    case 'scope': {
      const { numbers, revision } = scope()
      output('numbers', numbers)
      output('revision', revision)
      console.log(numbers === 'none' ? 'Known scope: no tagged tests required.' : `Selected tagged-test issues: ${numbers}`)
      break
    }
    case 'worker': worker(process.env); break
    case 'verdict': verdict(process.env); break
    default: throw new Error('Expected scope, worker or verdict')
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
