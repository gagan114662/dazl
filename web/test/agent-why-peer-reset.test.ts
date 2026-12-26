import assert from 'node:assert/strict'
import test from 'node:test'
import { agentReport, type ToolError } from '../lib/evals/agent-why.ts'

// #2722: three ad hoc trace reads ended with a Python urllib peer reset. The report must give operators a next action without printing command output.
const pythonReset = 'Exit code 1\nTraceback (most recent call last):\n  in urlopen\nConnectionResetError: [Errno 104] Connection reset by peer'
const now = Date.parse('2026-12-29T00:00:00Z')
const readError = (task: string, output: string): ToolError => ({ name: 'tool Bash', output, task, at: now - 60_000 })

const report = (errors: ToolError[]) => agentReport({
  events: [], recent: [], errors, seen: new Map([['DAZL-1', now]]), pulls: new Map(), waiting: new Set(), now, hours: 48, project: 'DAZL',
})

test('#2722: a Python peer reset calls for stopping the read and checking the service first', () => {
  const text = report([readError('DAZL-1', pythonReset.replace('104', '54')), readError('DAZL-2', pythonReset)])
  assert.match(text, /^Mistake to fix: "an ad hoc Python HTTP read ended with an unhandled peer reset" came back in 2 task\(s\) after its fix\. Stop the read and report an unknown result\. Check the service before trying again\. Find why agents still do it, and fix that\.$/m)
  assert.doesNotMatch(text, /Traceback|Errno|ConnectionResetError/)
})

test('#2722: a peer reset from a different client is not treated as an unhandled Python error', () => {
  const text = report(['DAZL-1', 'DAZL-2'].map(task => readError(task, 'Exit code 56\ncurl: (56) Recv failure: Connection reset by peer')))
  assert.match(text, /^Mistake to fix: none was repeated\.$/m)
  assert.match(text, /^\s+2  tool Bash$/m)
})
