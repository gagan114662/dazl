// dazl-qa#31: ops/uptime/probe.mjs also watches the two deep health addresses (rule `deep`): the app's
// /api/health/deep (db_write, scan_progress, provider_credential) and the lead engine's /dazl/health/deep (database,
// credential, workers). Against a local stand-in whose bodies have the shapes read from production on 2026-12-07.
// Alerts go to UPTIME_ALERT_CMD (a script that appends its JSON argument to a file). No outside network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const probe = fileURLToPath(new URL('../../ops/uptime/probe.mjs', import.meta.url))
const T = mkdtempSync(path.join(tmpdir(), 'uptime-deep-'))
test.after(() => rmSync(T, { recursive: true, force: true }))

type Json = Record<string, unknown>
const LEAK = 'SHOULD-NOT-LEAK'
// what production answers when all is well (plus fields that must never reach an alert)
const appGreen = (): Json => ({ ok: true, commit: 'c'.repeat(40), instance: `inst-${LEAK}`, db: 'sqlite', age_s: 0, failing: [], checks: {
  db_write: { ok: true, ms: 1 }, scan_progress: { ok: true, ms: 0, stuck: 0, limit_s: 195 }, provider_credential: { ok: true, ms: 0, note: `presence only ${LEAK}` } } })
const engineGreen = (): Json => ({ ok: true, checks: { database: { ok: true }, credential: { ok: true }, workers: { ok: true } } })
const appRed = (name: string, v: Json): Json => { const b = appGreen() as { ok: boolean; failing: string[]; checks: Record<string, Json> }; b.ok = false; b.failing = [name]; b.checks[name] = { ...b.checks[name], ...v, ok: false }; return b }
const engineRed = (name: string, why: string): Json => { const b = engineGreen() as { ok: boolean; checks: Record<string, Json> }; b.ok = false; b.checks[name] = { ok: false, why }; return b }

// the stand-in: each path answers what `mode` says. 'hang' never answers; 'stall' sends its headers and half a body
// and then nothing; a string is sent as it is (not JSON).
type Answer = { status: number; body: Json | string } | 'hang' | 'stall'
const green = (): { app: Answer; engine: Answer } => ({ app: { status: 200, body: appGreen() }, engine: { status: 200, body: engineGreen() } })
let mode = green()
const hung: import('node:http').ServerResponse[] = []
const server = createServer((req, res) => {
  const a = req.url === '/app-deep' ? mode.app : req.url === '/engine-deep' ? mode.engine : undefined
  if (!a) { res.writeHead(404); res.end(); return }
  if (a === 'hang') { hung.push(res); return }
  if (a === 'stall') { hung.push(res); res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"ok":true,'); return }
  res.writeHead(a.status, { 'content-type': typeof a.body === 'string' ? 'text/html' : 'application/json' }); res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body))
})
await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
test.after(() => { for (const r of hung) r.destroy(); server.close() })
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
const APP = `${base}/app-deep`, ENGINE = `${base}/engine-deep`

const alertLog = path.join(T, 'alerts.jsonl'), alertCmd = path.join(T, 'alert.sh')
writeFileSync(alertCmd, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${alertLog}\n`); chmodSync(alertCmd, 0o755)
const alerts = (): Json[] => existsSync(alertLog) ? readFileSync(alertLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
// the probe as the units run it, with the app's deep check named and the engine's given by --engine-deep
const run = (state: string, extra: string[] = [], env: Record<string, string> = {}) => new Promise<{ code: number | null; out: string; line: { ok: boolean; checks: Json[] } | null }>(resolve => {
  const args = [probe, '--state', state, '--check', `app-deep=${APP}=deep`, ...(extra.includes('--engine-deep') ? [] : ['--engine-deep', ENGINE]), ...(extra.includes('--timeout-ms') ? [] : ['--timeout-ms', '15000']), ...extra]
  const p = spawn(process.execPath, args, { env: { PATH: process.env.PATH!, UPTIME_ALERT_CMD: alertCmd, ...env } as unknown as NodeJS.ProcessEnv })
  let out = ''; p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { out += d })
  p.on('close', code => { let line = null; try { line = JSON.parse(out.trim().split('\n').pop()!) } catch { /* not a result line */ } resolve({ code, out, line }) })
})
let n = 0
const stateFile = () => path.join(T, `s${n++}.json`)
// everything an alert may carry: the keys below, and no value taken from a response body except component names
const ALERT_KEYS = ['at', 'check', 'consecutive_failures', 'down_alert_delivered', 'down_since', 'failing', 'failing_since', 'host', 'level', 'reason', 'state', 'text', 'type', 'url']
const clean = (a: Json) => {
  assert.ok(!JSON.stringify(a).includes(LEAK), `nothing from the body: ${JSON.stringify(a)}`)
  for (const k of Object.keys(a)) assert.ok(ALERT_KEYS.includes(k), `unexpected alert field ${k}`)
}

test('all green: exit 0, both deep checks up, no alert', async () => {
  mode = green()
  const r = await run(stateFile()); assert.equal(r.code, 0, r.out)
  assert.deepEqual(r.line?.checks, [{ check: 'app-deep', up: true }, { check: 'engine-deep', up: true }]); assert.deepEqual(alerts(), [])
})

const RED: [string, 'app' | 'engine', Json, string, RegExp][] = [
  ['db_write', 'app', appRed('db_write', { reason: 'error' }), 'database write failed', /dazl app-deep is RED: database write failed \(/],
  ['db_write', 'app', appRed('db_write', { reason: 'mismatch' }), 'database write did not read back', /is RED: database write did not read back/],
  ['scan_progress', 'app', appRed('scan_progress', { reason: 'stuck', stuck: 3 }), 'no scan has progressed (3 stuck past the limit)', /is RED: no scan has progressed \(3 stuck past the limit\)/],
  ['scan_progress', 'app', appRed('scan_progress', { reason: 'error', stuck: null }), 'scan progress check failed', /is RED: scan progress check failed/],
  ['provider_credential', 'app', appRed('provider_credential', { reason: 'missing' }), 'provider credential missing', /is RED: provider credential missing/],
  // dazl-qa#31/#32: the provider refused the app's key. The answer's own sentence (`detail`) is never quoted.
  ['provider_credential', 'app', appRed('provider_credential', { reason: 'refused', detail: `the model provider refused ${LEAK}` }), 'model provider refused the key', /is RED: model provider refused the key \(/],
  ['provider_credential', 'app', appRed('provider_credential', { reason: 'out_of_credit', detail: `credit ${LEAK}` }), 'model provider account is out of credit', /is RED: model provider account is out of credit \(/],
  ['database', 'engine', engineRed('database', `OperationalError ${LEAK}`), 'engine database write failed', /dazl engine-deep is RED: engine database write failed \(/],
  ['credential', 'engine', engineRed('credential', `no API key ${LEAK}`), 'engine search credential missing', /is RED: engine search credential missing/],
  ['workers', 'engine', engineRed('workers', `not running: web search ${LEAK}`), 'engine workers not running', /is RED: engine workers not running/],
]
for (const [name, side, body, words, text] of RED) {
  test(`${side} ${name} red (${words}): named in plain words after two failures in a row, one recovery notice`, async () => {
    const st = stateFile(), before = alerts().length, check = `${side}-deep`
    mode = green(); mode[side] = { status: 503, body }
    let r = await run(st); assert.equal(r.code, 1, r.out); assert.equal(alerts().length, before, 'one failure is not an alert yet')
    r = await run(st); assert.equal(r.code, 1, r.out)
    let a = alerts().slice(before); assert.equal(a.length, 1, r.out)
    assert.deepEqual([a[0].check, a[0].state, a[0].level, a[0].reason, a[0].failing, a[0].consecutive_failures], [check, 'red', 'error', words, [name], 2])
    assert.match(String(a[0].text), text); assert.ok(!/\bDOWN\b/.test(String(a[0].text)), 'a red deep check is not called DOWN'); clean(a[0])
    // the other side is still reported, as up
    assert.deepEqual(r.line?.checks.find(c => c.check !== check), { check: side === 'app' ? 'engine-deep' : 'app-deep', up: true })
    r = await run(st); assert.equal(alerts().length, before + 1, 'still red: no repeat inside the reminder interval')
    mode = green()
    r = await run(st); assert.equal(r.code, 0, r.out); a = alerts().slice(before); assert.equal(a.length, 2)
    assert.deepEqual([a[1].check, a[1].state, a[1].level], [check, 'recovered', 'info']); assert.match(String(a[1].text), new RegExp(`dazl ${check} is GREEN again`)); clean(a[1])
    r = await run(st); assert.equal(alerts().length, before + 2, 'recovered once')
  })
}

test('two components red at once are both named; an unlisted check is counted, never quoted', async () => {
  const st = stateFile(), before = alerts().length
  const body = appRed('db_write', { reason: 'error' }) as { failing: string[]; checks: Record<string, Json> }
  body.checks.provider_credential = { ok: false, ms: 0, reason: 'missing' }; body.checks[`x ${LEAK}`] = { ok: false, reason: LEAK }
  mode = green(); mode.app = { status: 503, body }
  await run(st); const r = await run(st); const a = alerts().slice(before); assert.equal(a.length, 1, r.out)
  assert.equal(a[0].reason, 'database write failed, provider credential missing, 1 unlisted check failed'); assert.deepEqual(a[0].failing, ['db_write', 'provider_credential']); clean(a[0])
  assert.ok(!r.out.includes(LEAK), 'nor in the probe\'s own output')
})

test('no answer in time is reported as SLOW, never as down; so is a component that timed out', async () => {
  let st = stateFile(), before = alerts().length
  mode = green(); mode.app = 'hang'
  let r = await run(st, ['--timeout-ms', '400']); assert.equal(r.code, 1, r.out); assert.equal(alerts().length, before)
  r = await run(st, ['--timeout-ms', '400']); let a = alerts().slice(before); assert.equal(a.length, 1, r.out)
  assert.deepEqual([a[0].check, a[0].state, a[0].level, a[0].reason, a[0].failing], ['app-deep', 'slow', 'warn', 'no answer in 400 ms', []])
  assert.match(String(a[0].text), /dazl app-deep is SLOW \(not confirmed red\): no answer in 400 ms/); assert.ok(!/DOWN|RED:/.test(String(a[0].text)))
  assert.deepEqual(r.line?.checks[1], { check: 'engine-deep', up: true }, 'the engine is still reported')
  mode = green(); r = await run(st); a = alerts().slice(before); assert.equal(a.length, 2); assert.equal(a[1].state, 'recovered')

  // an answer that starts and then stalls is slow too, not "unreadable"
  st = stateFile(); before = alerts().length
  mode = green(); mode.engine = 'stall'
  await run(st, ['--timeout-ms', '400']); r = await run(st, ['--timeout-ms', '400']); a = alerts().slice(before); assert.equal(a.length, 1, r.out)
  assert.deepEqual([a[0].check, a[0].state, a[0].level, a[0].reason], ['engine-deep', 'slow', 'warn', 'no answer in 400 ms'])

  // the app answered, but one of its own checks ran out of its budget; the engine is busy with a check
  st = stateFile(); before = alerts().length
  mode = { app: { status: 503, body: appRed('db_write', { reason: 'timeout' }) }, engine: { status: 503, body: engineRed('database', 'a check is still under way') } }
  await run(st); r = await run(st); a = alerts().slice(before); assert.equal(a.length, 2, r.out)
  assert.deepEqual(a.map(x => [x.check, x.state, x.level, x.reason]).sort(), [['app-deep', 'slow', 'warn', 'database write timed out'], ['engine-deep', 'slow', 'warn', 'engine check still under way']])
  for (const x of a) { assert.match(String(x.text), /is SLOW \(not confirmed red\)/); clean(x) }
})

test('an answer that is not JSON, or has no component states, is reported as unreadable with the status only', async () => {
  for (const [answer, reason] of [
    [{ status: 200, body: `<html>${LEAK}</html>` }, 'HTTP 200 but the answer is not a JSON object'],
    [{ status: 502, body: `<html>bad gateway ${LEAK}</html>` }, 'HTTP 502 and the answer is not a JSON object'],
    [{ status: 200, body: { ok: true, note: LEAK } }, 'HTTP 200 without component states'],
    [{ status: 200, body: [LEAK] as unknown as Json }, 'HTTP 200 but the answer is not a JSON object'],
  ] as [Answer, string][]) {
    const st = stateFile(), before = alerts().length
    mode = green(); mode.engine = answer
    await run(st); const r = await run(st); assert.equal(r.code, 1, r.out)
    const a = alerts().slice(before); assert.equal(a.length, 1, r.out)
    assert.deepEqual([a[0].check, a[0].state, a[0].level, a[0].reason, a[0].failing], ['engine-deep', 'unreadable', 'error', reason, []])
    assert.match(String(a[0].text), /dazl engine-deep is UNREADABLE: HTTP/); clean(a[0]); assert.ok(!r.out.includes(LEAK))
  }
})

test('200 with ok:false is red: with the component when one is named, and in words when none is', async () => {
  let st = stateFile(), before = alerts().length
  mode = green(); mode.app = { status: 200, body: appRed('provider_credential', { reason: 'missing' }) }
  await run(st); let r = await run(st); let a = alerts().slice(before); assert.equal(a.length, 1, r.out)
  assert.deepEqual([a[0].state, a[0].reason], ['red', 'provider credential missing'])
  st = stateFile(); before = alerts().length
  mode = green(); mode.app = { status: 200, body: { ...appGreen(), ok: false } }
  await run(st); r = await run(st); a = alerts().slice(before); assert.equal(a.length, 1, r.out)
  assert.deepEqual([a[0].state, a[0].reason, a[0].failing], ['red', 'HTTP 200, not ok, no failing component named', []])
  // and the reverse: ok:true cannot hide a component that says it failed, nor can a 503 pass on a green body
  st = stateFile(); before = alerts().length
  mode = green(); mode.app = { status: 200, body: { ...appRed('db_write', { reason: 'error' }), ok: true } }
  await run(st); r = await run(st); a = alerts().slice(before); assert.equal(a.length, 1, r.out); assert.equal(a[0].reason, 'database write failed')
  st = stateFile(); before = alerts().length
  mode = green(); mode.app = { status: 503, body: appGreen() }
  await run(st); r = await run(st); a = alerts().slice(before); assert.equal(a.length, 1, r.out); assert.deepEqual([a[0].state, a[0].reason], ['red', 'HTTP 503, no failing component named'])
})

test('the engine check can be switched off, and its address set, by flag or by UPTIME_ENGINE_DEEP_URL', async () => {
  mode = green(); mode.engine = { status: 503, body: engineRed('workers', 'x') }
  const st = stateFile(), before = alerts().length
  for (let i = 0; i < 2; i++) { const r = await run(st, ['--engine-deep', 'off']); assert.equal(r.code, 0, r.out); assert.deepEqual(r.line?.checks, [{ check: 'app-deep', up: true }]) }
  // the environment (the units' env file) says the same; a flag wins over it
  const viaEnv = (v: string, extra: string[] = []) => new Promise<{ code: number | null; out: string }>(resolve => {
    const p = spawn(process.execPath, [probe, '--print-checks', ...extra], { env: { PATH: process.env.PATH!, UPTIME_ENGINE_DEEP_URL: v } as unknown as NodeJS.ProcessEnv })
    let out = ''; p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { out += d }); p.on('close', code => resolve({ code, out }))
  })
  const names = (out: string) => (JSON.parse(out) as { name: string; url: string; rule: string }[]).map(c => `${c.name}=${c.url}=${c.rule}`)
  let r = await viaEnv(''); assert.equal(r.code, 0, r.out)
  assert.deepEqual(names(r.out), ['prod=https://dazl.ai/api/health=http', 'prod-scheduler=https://dazl.ai/api/health/scheduler=scheduler', 'staging=https://staging.dazl.ai/api/health=http',
    'prod-deep=https://dazl.ai/api/health/deep=deep', 'engine-deep=https://api.dazl.ai/dazl/health/deep=deep'], 'the defaults watch both deep addresses')
  r = await viaEnv('off'); assert.ok(!names(r.out).some(c => c.startsWith('engine-deep')), r.out); assert.ok(names(r.out).some(c => c.startsWith('prod-deep=')), 'the app\'s own deep check stays')
  r = await viaEnv('https://engine.example/dazl/health/deep'); assert.ok(names(r.out).includes('engine-deep=https://engine.example/dazl/health/deep=deep'), r.out)
  r = await viaEnv('off', ['--engine-deep', ENGINE]); assert.ok(names(r.out).includes(`engine-deep=${ENGINE}=deep`), 'the flag wins')
  r = await viaEnv('off', ['--check', `engine-deep=${ENGINE}=deep`, '--engine-deep', 'https://engine.example/x']); assert.deepEqual(names(r.out), [`engine-deep=${ENGINE}=deep`], 'a --check of that name stands; not twice')
  assert.equal(alerts().length, before, 'nothing was sent')
})

test('an engine address that is not usable is that check\'s own failure: the other checks still run, and the value is never printed', async () => {
  for (const bad of [`disabled-${LEAK}`, `http://engine.example/${LEAK}`, `https://user:${LEAK}@engine.example/x`]) {
    const st = stateFile(), before = alerts().length
    mode = green()
    let r = await run(st, ['--engine-deep', 'ignored'], { UPTIME_ENGINE_DEEP_URL: bad }); assert.equal(r.code, 1, r.out)
    // (the flag wins over the environment: say it by the environment alone too)
    r = await run(st, ['--engine-deep', bad]); assert.equal(r.code, 1, r.out)
    assert.deepEqual(r.line?.checks[0], { check: 'app-deep', up: true }, 'the app is still checked and reported')
    const a = alerts().slice(before); assert.equal(a.length, 1, r.out)
    assert.deepEqual([a[0].check, a[0].state, a[0].url], ['engine-deep', 'unreachable', 'address not usable']); assert.match(String(a[0].text), /the engine address is not usable: set UPTIME_ENGINE_DEEP_URL/)
    clean(a[0]); assert.ok(!r.out.includes(LEAK))
  }
})

test('an unreachable engine is reported as unreachable, and the app\'s own result is still reported', async () => {
  // a port nothing listens on
  const dead = createServer(); await new Promise<void>(r => dead.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(dead.address() as { port: number }).port}/engine-deep`; await new Promise(r => dead.close(r))
  const st = stateFile(), before = alerts().length
  mode = green()
  let r = await run(st, ['--engine-deep', url]); assert.equal(r.code, 1, r.out)
  assert.deepEqual(r.line?.checks[0], { check: 'app-deep', up: true })
  r = await run(st, ['--engine-deep', url]); let a = alerts().slice(before); assert.equal(a.length, 1, r.out)
  assert.deepEqual([a[0].check, a[0].state, a[0].level], ['engine-deep', 'unreachable', 'error']); assert.match(String(a[0].text), /dazl engine-deep is UNREACHABLE: connection failed/)
  // and the app going red at the same time is its own alert
  mode.app = { status: 503, body: appRed('scan_progress', { reason: 'stuck', stuck: 1 }) }
  await run(st, ['--engine-deep', url]); r = await run(st, ['--engine-deep', url]); a = alerts().slice(before)
  assert.deepEqual(a.map(x => [x.check, x.state]), [['engine-deep', 'unreachable'], ['app-deep', 'red']]); assert.match(String(a[1].text), /no scan has progressed \(1 stuck past the limit\)/)
})

test('de-bounce: one red answer between two green ones never alerts; a reminder only after the interval', async () => {
  const st = stateFile(), before = alerts().length, red: Answer = { status: 503, body: appRed('db_write', { reason: 'error' }) }
  for (const a of [red, 'green', red, 'green', 'hang', 'green'] as (Answer | 'green')[]) { mode = green(); if (a !== 'green') mode.app = a; await run(st, ['--timeout-ms', '400']) }
  assert.equal(alerts().length, before, 'blips are not alerts')
  mode = green(); mode.app = red
  await run(st); await run(st); await run(st); assert.equal(alerts().length, before + 1)
  const s = JSON.parse(readFileSync(st, 'utf8')); s['app-deep'].alerted_at -= 61_000; writeFileSync(st, JSON.stringify(s))
  const r = await run(st, ['--remind-s', '60']); const a = alerts().slice(before); assert.equal(a.length, 2, r.out)
  assert.deepEqual([a[1].state, a[1].level], ['still_red', 'error']); assert.match(String(a[1].text), /dazl app-deep is STILL RED: database write failed/)
  await run(st, ['--remind-s', '60']); assert.equal(alerts().length, before + 2, 'one reminder per interval')
})

test('a component that turns red while the check is already alerted is told once, after two runs in a row; a changing count or a slow turn is not', async () => {
  const st = stateFile(), before = alerts().length
  mode = green(); mode.app = 'hang'
  await run(st, ['--timeout-ms', '400']); await run(st, ['--timeout-ms', '400']); assert.equal(alerts().length, before + 1, 'slow')
  // one red answer, one proxy page and one refused-looking answer in a slow spell are blips, not escalations
  for (const blip of [{ status: 503, body: appRed('db_write', { reason: 'error' }) }, 'hang', { status: 502, body: '<html>x</html>' }, 'hang', { status: 503, body: appRed('provider_credential', { reason: 'missing' }) }, 'hang'] as Answer[]) { mode.app = blip; await run(st, ['--timeout-ms', '400']) }
  assert.equal(alerts().length, before + 1, 'a single different answer while slow is not told')
  // slow turns out to be red: said once, when the second run in a row sees it
  mode.app = { status: 503, body: appRed('scan_progress', { reason: 'stuck', stuck: 1 }) }
  let r = await run(st); assert.equal(alerts().length, before + 1, 'not after one run')
  r = await run(st); let a = alerts().slice(before); assert.equal(a.length, 2, r.out)
  assert.deepEqual([a[1].state, a[1].reason, a[1].failing], ['red', 'no scan has progressed (1 stuck past the limit)', ['scan_progress']]); assert.match(String(a[1].text), /dazl app-deep is now RED: no scan has progressed/)
  // the count moves, the check goes slow and red again, the same component: nothing more
  for (const next of [{ status: 503, body: appRed('scan_progress', { reason: 'stuck', stuck: 2 }) }, 'hang', { status: 503, body: appRed('scan_progress', { reason: 'stuck', stuck: 5 }) }] as Answer[]) { mode.app = next; await run(st, ['--timeout-ms', '400']) }
  assert.equal(alerts().length, before + 2, 'no alert per change of count')
  // a second component: once
  const both = appRed('scan_progress', { reason: 'stuck', stuck: 5 }) as { checks: Record<string, Json> }; both.checks.db_write = { ok: false, ms: 1, reason: 'error' }
  mode.app = { status: 503, body: both as unknown as Json }
  await run(st); r = await run(st); a = alerts().slice(before); assert.equal(a.length, 3, r.out); assert.deepEqual(a[2].failing, ['db_write', 'scan_progress'])
  // flapping between the two components does not send more
  for (let i = 0; i < 3; i++) { mode.app = { status: 503, body: appRed(i % 2 ? 'db_write' : 'scan_progress', i % 2 ? { reason: 'error' } : { reason: 'stuck', stuck: 1 }) }; await run(st) }
  assert.equal(alerts().length, before + 3)
  mode = green(); await run(st); a = alerts().slice(before); assert.equal(a.length, 4); assert.equal(a[3].state, 'recovered')
  for (const x of a) clean(x)
})

test('an alert that could not be delivered is owed: sent on the next run, and the outage is told when it ends', async () => {
  const failCmd = path.join(T, 'fail.sh'); writeFileSync(failCmd, '#!/bin/sh\nexit 3\n'); chmodSync(failCmd, 0o755)
  const st = stateFile(), before = alerts().length
  mode = green(); mode.engine = { status: 503, body: engineRed('workers', 'x') }
  await run(st, [], { UPTIME_ALERT_CMD: failCmd }); await run(st, [], { UPTIME_ALERT_CMD: failCmd })
  assert.equal(JSON.parse(readFileSync(st, 'utf8'))['engine-deep'].down, false, 'not delivered: not recorded as alerted')
  mode = green()
  const r = await run(st); assert.equal(r.code, 0, r.out); const a = alerts().slice(before); assert.equal(a.length, 1)
  assert.deepEqual([a[0].state, a[0].down_alert_delivered], ['recovered', false]); assert.match(String(a[0].text), /dazl engine-deep was RED .*engine workers not running.* is GREEN again.*could not be delivered/)
})
