// A step that never yields holds every page and every search in this process: on 2026-12-12 one held dazl.ai for 167 seconds, and
// the stall line (lib/ops/loop-stall.ts) could only say so afterwards, without saying where. This guard runs beside the app on
// its own thread, so it keeps working while the app does not:
//   - blocked for STACK_MS: it writes where the app is stuck (the JavaScript call stack, read through the inspector), once;
//   - blocked for KILL_MS: it ends the process, and the service manager starts a fresh one within seconds. A search that was
//     running is picked up again by its saved claim. An app that answers nothing for that long is already down.
// DAZL_LOOP_GUARD=0 turns it off. The guard never throws into the app.
import { Worker } from 'node:worker_threads'

export const LOOP_GUARD_STACK_MS = 10_000
export const LOOP_GUARD_KILL_MS = 45_000

// Plain CommonJS, kept as text: the app's bundler does not have to find a second entry file. It is started without the app's
// own command-line flags, so a flag that changes how code is read cannot stop the guard from starting.
const GUARD = `
const { workerData: d } = require('node:worker_threads'), fs = require('node:fs'), inspector = require('node:inspector')
const beat = new Int32Array(d.sab)
let last = Atomics.load(beat, 0), since = Date.now(), reported = false
const say = o => { try { fs.writeSync(2, JSON.stringify(o) + '\\n') } catch {} }
function where(blocked) {
  let s, got = false
  try {
    s = new inspector.Session(); s.connectToMainThread()
    // A frame carries the id of its script, not always its address: the addresses are announced once, when the debugger is enabled.
    const files = new Map()
    s.on('Debugger.scriptParsed', m => { if (m.params.url) files.set(m.params.scriptId, m.params.url) })
    s.on('Debugger.paused', m => {
      if (got) return
      got = true
      const stack = (m.params.callFrames || []).slice(0, 14).map(f => (f.functionName || '(anonymous)') + ' ' + String(f.url || files.get(f.location.scriptId) || '').split('/').slice(-3).join('/') + ':' + (f.location.lineNumber + 1) + ':' + (f.location.columnNumber + 1))
      say({ level: 'error', type: 'event_loop_blocked', blocked_ms: blocked, stack })
      s.post('Debugger.resume', () => { try { s.disconnect() } catch {} })
    })
    s.post('Debugger.enable', () => s.post('Debugger.pause'))
    setTimeout(() => { if (!got) { got = true; say({ level: 'error', type: 'event_loop_blocked', blocked_ms: blocked, stack: null, note: 'not in JavaScript' }); try { s.disconnect() } catch {} } }, 4000)
  } catch (e) { say({ level: 'error', type: 'event_loop_blocked', blocked_ms: blocked, stack: null, note: String(e && e.message || e).slice(0, 80) }) }
}
say({ level: 'info', type: 'loop_guard_started', stack_ms: d.stackMs, kill_ms: d.killMs })
setInterval(() => {
  const now = Atomics.load(beat, 0)
  if (now !== last) { last = now; since = Date.now(); reported = false; return }
  const blocked = Date.now() - since
  if (blocked >= d.stackMs && !reported) { reported = true; where(blocked) }
  if (blocked >= d.killMs) { say({ level: 'error', type: 'event_loop_blocked_restart', blocked_ms: blocked }); process.kill(d.pid, 'SIGKILL') }
}, Math.max(50, Math.min(500, d.stackMs / 4)))
`

let installed = false
export function installLoopGuard(opts: { stackMs?: number; killMs?: number } = {}): boolean {
  if (installed || process.env.DAZL_LOOP_GUARD === '0') return false
  installed = true
  try {
    const sab = new SharedArrayBuffer(4), beat = new Int32Array(sab)
    const tick = setInterval(() => { Atomics.add(beat, 0, 1) }, 250)
    tick.unref?.()
    const worker = new Worker(GUARD, { eval: true, execArgv: [], workerData: { sab, pid: process.pid, stackMs: opts.stackMs ?? LOOP_GUARD_STACK_MS, killMs: opts.killMs ?? LOOP_GUARD_KILL_MS } })
    worker.on('error', () => { /* the guard never breaks the app */ })
    worker.unref()
    return true
  } catch { return false }
}
