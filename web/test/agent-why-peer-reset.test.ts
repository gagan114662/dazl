import assert from 'node:assert/strict'
import test from 'node:test'
import { agentReport, type ToolError } from '../lib/evals/agent-why.ts'

// The #2722 replay groups three urllib failures across two tasks, using the observed exception wording and both OS error numbers.
const pythonReset = 'Exit code 1\nTraceback (most recent call last):\n  in urlopen\nConnectionResetError: [Errno 104] Connection reset by peer'
const afterRollout = Date.parse('2026-12-29T00:00:00Z')
const beforeRollout = Date.parse('2026-12-27T00:00:00Z')

const report = (calls: [task: string, output: string][], now = afterRollout) => {
  const errors: ToolError[] = calls.map(([task, output]) => ({ name: 'tool Bash', output, task, at: now - 60_000 }))
  return agentReport({
    events: [], recent: [], errors, outside: 0, seen: new Map([['TEST-1', now]]), pulls: new Map(), waiting: new Set(), now, hours: 48, project: 'TEST',
  })
}
const resetCalls: [task: string, output: string][] = [
  ['TEST-1', pythonReset.replace('104', '54')], ['TEST-1', pythonReset], ['TEST-2', pythonReset],
]

test('#2722 review: before rollout the reset row gives guidance without assigning the fix again', () => {
  const text = report(resetCalls, beforeRollout)
  assert.match(text, /^ +3 +2 +1 min ago +a Python HTTP read ended with an unhandled peer reset: a fix is on its way to the agents\. Stop the read and report an unknown result\. Check the service before trying again\.$/m)
  assert.match(text, /^Mistake to fix: Repeated mistakes are deferred\b/m)
})

test('#2722: a Python peer reset calls for stopping the read and checking the service first', () => {
  const text = report(resetCalls)
  assert.match(text, /^Mistake to fix: "a Python HTTP read ended with an unhandled peer reset" came back in 2 task\(s\) after its fix\. Stop the read and report an unknown result\. Check the service before trying again\. Find why agents still do it, and fix that\.$/m)
  assert.doesNotMatch(text, /Traceback|Errno|ConnectionResetError/)
})

test('#2722: a peer reset from a different client is not treated as an unhandled Python error', () => {
  const text = report(['TEST-1', 'TEST-2'].map(task => [task, 'Exit code 56\ncurl: (56) Recv failure: Connection reset by peer']))
  assert.match(text, /^Mistake to fix: none was repeated\.$/m)
  assert.match(text, /^\s+2  tool Bash$/m)
})
