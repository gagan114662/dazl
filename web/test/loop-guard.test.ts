// The app is one process: a step that never yields holds every page. The guard, on its own thread, must say where the app is
// stuck and then end the process so the service manager starts a fresh one. Real child processes, a real never-yielding step.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const guard = fileURLToPath(new URL('../lib/ops/loop-guard.ts', import.meta.url))
const run = (body: string, env: Record<string, string> = {}) => spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
  `import { installLoopGuard } from ${JSON.stringify(guard)}\nconst on = installLoopGuard({ stackMs: 400, killMs: 2500 })\nconsole.log('guard', on)\n${body}`],
  { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } })
const lines = (err: string) => err.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l))

test('a step that never yields is named, then the process is ended', () => {
  const r = run(`function stuckInALoop() { for (;;) { Math.sqrt(2) } }\nsetTimeout(stuckInALoop, 1200)`)
  assert.equal(r.signal, 'SIGKILL', r.stderr.slice(-300))
  const out = lines(r.stderr)
  const where = out.find(l => l.type === 'event_loop_blocked')
  assert.ok(where?.stack?.some((f: string) => f.startsWith('stuckInALoop ')), JSON.stringify(where))
  assert.ok(out.some(l => l.type === 'event_loop_blocked_restart' && l.blocked_ms >= 2500))
})

test('a pattern that never finishes on a page is named too', () => {
  const r = run(`function stuckInAPattern() { return /^(a+)+$/.test('a'.repeat(40) + '!') }\nsetTimeout(stuckInAPattern, 1200)`)
  assert.equal(r.signal, 'SIGKILL', r.stderr.slice(-300))
  assert.ok(lines(r.stderr).find(l => l.type === 'event_loop_blocked')?.stack?.some((f: string) => f.startsWith('stuckInAPattern ')), r.stderr.slice(-400))
})

test('a slow step that does finish is reported once and the app keeps running', () => {
  const r = run(`setTimeout(() => { const end = Date.now() + 1200; while (Date.now() < end) {} ; setTimeout(() => { console.log('still here'); process.exit(0) }, 800) }, 1200)`)
  assert.equal(r.status, 0, r.stderr.slice(-300))
  assert.match(r.stdout, /still here/)
  assert.equal(lines(r.stderr).filter(l => l.type === 'event_loop_blocked').length, 1)
  assert.equal(lines(r.stderr).filter(l => l.type === 'event_loop_blocked_restart').length, 0)
})

test('an app that is working is left alone, and the guard can be turned off', () => {
  const busy = run(`let n = 0; const t = setInterval(() => { if (++n > 30) { clearInterval(t); process.exit(0) } }, 100)`)
  assert.equal(busy.status, 0); assert.deepEqual(lines(busy.stderr).map(l => l.type), ['loop_guard_started'], 'it says it is on, and nothing else')
  const off = run(`process.exit(0)`, { DAZL_LOOP_GUARD: '0' })
  assert.match(off.stdout, /guard false/)
})
