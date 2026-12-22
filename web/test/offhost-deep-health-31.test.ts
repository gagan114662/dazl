// dazl-qa#31: .github/workflows/offhost-uptime.yml also asks the two deep health addresses (jobs deep-app and
// deep-engine, one script). The scripts are taken out of the workflow file and run here with bash against a local
// stand-in. `curl` is a wrapper that records a Telegram send instead of making it and refuses every address that is
// not loopback; `gh` answers from fixtures through the workflow's own --jq expressions; `sleep` returns at once.
// No outside network, no real alert.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const workflow = readFileSync(new URL('../../.github/workflows/offhost-uptime.yml', import.meta.url), 'utf8')
// every `run: |` block, by the job it belongs to
const scripts: Record<string, string> = {}
{
  let job = ''
  const lines = workflow.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const j = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(lines[i]); if (j) job = j[1]
    const m = /^( +)run: \|\s*$/.exec(lines[i]); if (!m) continue
    const body: string[] = []
    for (i++; i < lines.length && (lines[i].trim() === '' || lines[i].startsWith(`${m[1]}  `)); i++) body.push(lines[i].slice(m[1].length + 2))
    i--; scripts[job] = body.join('\n')
  }
}

const T = mkdtempSync(path.join(tmpdir(), 'offhost-deep-'))
test.after(() => rmSync(T, { recursive: true, force: true }))
const which = (c: string) => spawnSync('sh', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim()
const realCurl = which('curl'), haveTools = !!realCurl && !!which('jq') && !!which('bash')
const tools = { skip: haveTools ? false : 'curl, jq and bash are needed to run the workflow script' }

type Json = Record<string, unknown>
const LEAK = 'SHOULD-NOT-LEAK'
const appGreen = (): Json => ({ ok: true, commit: 'c'.repeat(40), instance: LEAK, failing: [], checks: { db_write: { ok: true, ms: 1 }, scan_progress: { ok: true, ms: 0, stuck: 0, limit_s: 195 }, provider_credential: { ok: true, ms: 0, note: LEAK } } })
const engineGreen = (): Json => ({ ok: true, checks: { database: { ok: true }, credential: { ok: true }, workers: { ok: true } } })
const red = (b: Json, name: string, v: Json): Json => ({ ...b, ok: false, checks: { ...(b.checks as Json), [name]: { ...((b.checks as Record<string, Json>)[name]), ...v, ok: false } } })

// the stand-in: answers are taken from a queue per path (the last one repeats); 'hang' never answers
type Answer = { status: number; body: Json | string } | 'hang'
const queue: Record<string, Answer[]> = { '/app': [], '/engine': [], '/health': [] }
const asked: Record<string, number> = { '/app': 0, '/engine': 0, '/health': 0 }
const hung: import('node:http').ServerResponse[] = []
const server = createServer((req, res) => {
  const q = queue[req.url ?? '']; if (!q) { res.writeHead(404); res.end(); return }
  asked[req.url!]++
  const a = q.length > 1 ? q.shift()! : q[0]
  if (a === 'hang') { hung.push(res); return }
  res.writeHead(a.status, { 'content-type': 'application/json' }); res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body))
})
await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
test.after(() => { for (const r of hung) r.destroy(); server.close() })
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`

// stand-ins on PATH
const bin = path.join(T, 'bin'); mkdirSync(bin)
const sent = path.join(T, 'sent.txt'), runsJson = path.join(T, 'runs.json'), jobsJson = path.join(T, 'jobs.json')
const sh = (name: string, body: string) => { writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(path.join(bin, name), 0o755) }
// curl: a Telegram send is recorded (its text only) and answered with a Telegram acknowledgment and HTTP 200; a loopback address goes to the real curl with a
// short time limit; anything else is refused
sh('curl', `text=; prev=; url=
for a in "$@"; do case "$a" in https://api.telegram.org/*) url=tg ;; http://127.0.0.1:*) url=local ;; http*) url=other ;; esac
  if [ "$prev" = --data-urlencode ]; then case "$a" in text=*) text=\${a#text=} ;; esac; fi; prev=$a; done
if [ "$url" = tg ]; then printf '%s\\n' "$text" >> ${sent}; printf '{"ok":true}\\n200'; exit 0; fi
[ "$url" = local ] || { echo "curl stand-in: refused" >&2; printf 000; exit 7; }
args=(); skip=0
for a in "$@"; do if [ $skip = 1 ]; then skip=0; continue; fi; case "$a" in --max-time|--connect-timeout) skip=1 ;; *) args+=("$a") ;; esac; done
exec ${realCurl} --max-time 1 "\${args[@]}"`)
// gh: `run list` and `api .../jobs` answer the fixtures through the caller's own --jq
sh('gh', `expr=; file=; prev=
for a in "$@"; do [ "$prev" = --jq ] && expr=$a; case "$a" in list) file=${runsJson} ;; repos/*/actions/runs/*/jobs) file=${jobsJson} ;; esac; prev=$a; done
[ -z "\${GH_FAIL:-}" ] || { echo "gh stand-in: API failure" >&2; exit 1; }
[ -n "$file" ] && [ -n "$expr" ] || { echo "gh stand-in: unexpected call: $*" >&2; exit 1; }
jq -r "$expr" "$file"`)
sh('sleep', 'exit 0')
sh('date', `case "$*" in *%Y-%m-%dT%H*) echo "\${FAKE_HOUR:-2026-12-07T10}" ;; *) echo "\${FAKE_NOW:-10:07}" ;; esac`)

const sentNow = () => existsSync(sent) ? readFileSync(sent, 'utf8').trim().split('\n').filter(Boolean) : []
// the previous run: when it was made and how each job ended
const previous = (jobs: Record<string, string>, hour = '2026-12-07T10') => {
  writeFileSync(runsJson, JSON.stringify([{ databaseId: 77, createdAt: `${hour}:02:00Z`, conclusion: Object.values(jobs).includes('failure') ? 'failure' : 'success' }]))
  writeFileSync(jobsJson, JSON.stringify({ jobs: Object.entries(jobs).map(([name, conclusion]) => ({ name, conclusion })) }))
}
const runJob = (job: string, env: Record<string, string>) => new Promise<{ code: number | null; out: string }>(resolve => {
  const cwd = mkdtempSync(path.join(T, 'run-'))
  const p = spawn('bash', ['-e', '-c', scripts[job] ?? 'echo "no such job script"; exit 99'], { cwd, env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'o/r', GITHUB_WORKSPACE: fileURLToPath(new URL('../..', import.meta.url)), OPS_ALERT_WEBHOOK_URL: 'https://api.telegram.org/botSTANDIN/sendMessage?chat_id=1', ...env } as unknown as NodeJS.ProcessEnv })
  let out = ''; p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { out += d }); p.on('close', code => resolve({ code, out }))
})
const deep = (target: 'app' | 'engine', env: Record<string, string> = {}) => runJob('deep', { DEEP_TARGET: target, DEEP_URL: `${base}/${target}`, ...env })
const allGreen = { ping: 'success', 'deep-app': 'success', 'deep-engine': 'success' }

test('the workflow has the deep jobs: app and engine, the engine address from a repository variable, no new permission', () => {
  assert.ok(scripts.ping, 'the health job is still there'); assert.ok(scripts.deep, 'a deep job with a script')
  assert.match(workflow, /name: deep-\$\{\{ matrix\.target \}\}/); assert.match(workflow, /target: \[app, engine\]/); assert.match(workflow, /fail-fast: false/)
  assert.match(workflow, /https:\/\/dazl\.ai\/api\/health\/deep/); assert.match(workflow, /vars\.ENGINE_DEEP_HEALTH_URL \|\| 'https:\/\/api\.dazl\.ai\/dazl\/health\/deep'/)
  // Intent (review, off-host verdict): the only addition is a sparse checkout of the shared judge, with read-only contents and no kept credential.
  assert.match(workflow, /^permissions:\n {2}actions: read\n {2}contents: read\n(?! )/m, 'reads run results and the judge file only')
  assert.deepEqual(workflow.match(/uses: .*/g), ['uses: actions/checkout@v4'], 'one checkout, no other action'); assert.match(workflow, /persist-credentials: false/)
  const sparseOk = (w: string) => /sparse-checkout: ops\/health-smoke\.mjs\n/.test(w) && /sparse-checkout-cone-mode: false/.test(w)
  assert.ok(sparseOk(workflow), 'the checkout is sparse: only the judge, not cone mode')
  assert.ok(!sparseOk(workflow.replace('sparse-checkout-cone-mode: false', '')), 'a checkout without the cone-mode setting is refused')
  assert.ok(!sparseOk(workflow.replace('sparse-checkout: ops/health-smoke.mjs', 'sparse-checkout: ops')), 'a wider checkout is refused')
  assert.ok(!/systemctl|restart|ssh /.test(scripts.deep), 'it restarts nothing')
})

test('green: no message, exit 0; green after red: one "GREEN again"', tools, async () => {
  const before = sentNow().length
  queue['/app'] = [{ status: 200, body: appGreen() }]; queue['/engine'] = [{ status: 200, body: engineGreen() }]
  previous(allGreen)
  for (const t of ['app', 'engine'] as const) { const r = await deep(t); assert.equal(r.code, 0, r.out) }
  assert.equal(sentNow().length, before)
  previous({ ...allGreen, 'deep-engine': 'failure' })
  let r = await deep('engine'); assert.equal(r.code, 0, r.out)
  r = await deep('app'); assert.equal(r.code, 0, r.out)
  const s = sentNow().slice(before); assert.equal(s.length, 1, 'only the job that was red says so'); assert.match(s[0], /^dazl lead engine deep health is GREEN again \(10:07 UTC\)/)
})

const RED: ['app' | 'engine', Json, string][] = [
  ['app', red(appGreen(), 'db_write', { reason: 'error' }), 'RED: database write failed'],
  ['app', red(appGreen(), 'db_write', { reason: 'mismatch' }), 'RED: database write did not read back'],
  ['app', red(appGreen(), 'scan_progress', { reason: 'stuck', stuck: 2 }), 'RED: no scan has progressed (2 stuck past the limit)'],
  ['app', red(appGreen(), 'provider_credential', { reason: 'missing' }), 'RED: provider credential missing'],
  ['app', red(appGreen(), 'provider_credential', { reason: 'refused', detail: `refused ${LEAK}` }), 'RED: model provider refused the key'],
  ['app', red(appGreen(), 'provider_credential', { reason: 'out_of_credit', detail: `credit ${LEAK}` }), 'RED: model provider account is out of credit'],
  ['app', red(red(appGreen(), 'db_write', { reason: 'error' }), `x ${LEAK}`, { reason: LEAK }), 'RED: database write failed, 1 unlisted check failed'],
  ['engine', red(engineGreen(), 'database', { why: `OperationalError ${LEAK}` }), 'RED: engine database write failed'],
  ['engine', red(engineGreen(), 'credential', { why: LEAK }), 'RED: engine search credential missing'],
  ['engine', red(engineGreen(), 'workers', { why: `not running: ${LEAK}` }), 'RED: engine workers not running'],
  ['app', red(appGreen(), 'db_write', { reason: 'timeout' }), 'SLOW (not confirmed red): database write timed out'],
  ['engine', red(engineGreen(), 'database', { why: 'a check is still under way' }), 'SLOW (not confirmed red): engine check still under way'],
  ['app', { ...appGreen(), ok: false }, 'RED: HTTP 200, not ok, no failing component named'],
]
for (const [target, body, words] of RED) {
  test(`${target} ${words}: one message after three tries, with the component in plain words and nothing else from the answer`, tools, async () => {
    const before = sentNow().length, p = `/${target}`
    queue[p] = [{ status: body.ok === false && words.includes('HTTP 200') ? 200 : 503, body }]; asked[p] = 0
    previous(allGreen)
    const r = await deep(target); assert.equal(r.code, 1, r.out); assert.equal(asked[p], 3, 'three tries')
    const s = sentNow().slice(before); assert.equal(s.length, 1, r.out)
    assert.match(r.out, /alert accepted by Telegram/)
    assert.equal(s[0], `dazl ${target === 'app' ? 'app' : 'lead engine'} deep health is ${words} (10:07 UTC), three times in a minute, checked from outside the server.`)
    assert.ok(!r.out.includes(LEAK) && !s[0].includes(LEAK)); assert.ok(!/\bDOWN\b/.test(s[0])); assert.ok(!r.out.includes('botSTANDIN'), 'the destination is never printed')
  })
}

test('one red answer followed by a green one is not an alert', tools, async () => {
  const before = sentNow().length
  queue['/app'] = [{ status: 503, body: red(appGreen(), 'db_write', { reason: 'error' }) }, { status: 200, body: appGreen() }]; asked['/app'] = 0
  previous(allGreen)
  const r = await deep('app'); assert.equal(r.code, 0, r.out); assert.equal(asked['/app'], 2); assert.equal(sentNow().length, before)
})

test('no answer in time is SLOW, a refused connection UNREACHABLE, a page that is not JSON UNREADABLE', tools, async () => {
  const before = sentNow().length
  previous(allGreen)
  queue['/engine'] = ['hang']
  let r = await deep('engine'); assert.equal(r.code, 1, r.out)
  const dead = createServer(); await new Promise<void>(res => dead.listen(0, '127.0.0.1', res))
  const url = `http://127.0.0.1:${(dead.address() as { port: number }).port}/engine`; await new Promise(res => dead.close(res))
  r = await deep('engine', { DEEP_URL: url }); assert.equal(r.code, 1, r.out)
  queue['/engine'] = [{ status: 502, body: `<html>${LEAK}</html>` }]
  r = await deep('engine'); assert.equal(r.code, 1, r.out); assert.ok(!r.out.includes(LEAK))
  queue['/engine'] = [{ status: 200, body: { ok: true, note: LEAK } }]
  r = await deep('engine'); assert.equal(r.code, 1, r.out); assert.ok(!r.out.includes(LEAK))
  const s = sentNow().slice(before).map(x => x.replace(/ \(10:07 UTC\).*$/, ''))
  assert.deepEqual(s, ['dazl lead engine deep health is SLOW (not confirmed red): no answer in 20 s', 'dazl lead engine deep health is UNREACHABLE: connection failed',
    'dazl lead engine deep health is UNREADABLE: HTTP 502 and the answer is not a JSON object', 'dazl lead engine deep health is UNREADABLE: HTTP 200 without component states'])
})

test('still red: nothing more in the same hour, one reminder in the first run of a new hour', tools, async () => {
  const before = sentNow().length
  queue['/app'] = [{ status: 503, body: red(appGreen(), 'provider_credential', { reason: 'missing' }) }]
  previous({ ...allGreen, 'deep-app': 'failure' })
  let r = await deep('app'); assert.equal(r.code, 1, r.out); assert.equal(sentNow().length, before, 'already told this hour'); assert.match(r.out, /already alerted this hour/)
  previous({ ...allGreen, 'deep-app': 'failure' }, '2026-12-07T09')
  r = await deep('app'); assert.equal(r.code, 1, r.out)
  const s = sentNow().slice(before); assert.equal(s.length, 1); assert.match(s[0], /^dazl app deep health is STILL RED: provider credential missing \(10:07 UTC\)/)
})

test('the engine job does nothing when its address is "off"; the app job is unaffected by the engine', tools, async () => {
  const before = sentNow().length
  queue['/engine'] = [{ status: 503, body: red(engineGreen(), 'workers', {}) }]; asked['/engine'] = 0
  queue['/app'] = [{ status: 200, body: appGreen() }]
  previous({ ...allGreen, 'deep-engine': 'failure' })
  let r = await deep('engine', { DEEP_URL: 'off' }); assert.equal(r.code, 0, r.out); assert.match(r.out, /switched off/); assert.equal(asked['/engine'], 0)
  r = await deep('app'); assert.equal(r.code, 0, r.out); assert.equal(sentNow().length, before)
})

test('no alert destination: the red check still fails the run and says the message was not sent', tools, async () => {
  const before = sentNow().length
  queue['/app'] = [{ status: 503, body: red(appGreen(), 'db_write', { reason: 'error' }) }]
  previous(allGreen)
  const r = await deep('app', { OPS_ALERT_WEBHOOK_URL: '' }); assert.equal(r.code, 1, r.out); assert.match(r.out, /alert not confirmed \(configure a Telegram sendMessage URL with one chat_id\)/); assert.equal(sentNow().length, before)
})

// the health job reads how ITS OWN job ended last time: a red deep job must not make it say production is back
test('the health job: a red deep job in the previous run is not "production was down"', tools, async () => {
  const before = sentNow().length, env = { HEALTH_URL: `${base}/health`, TEST_ALERT: 'false' }
  queue['/health'] = [{ status: 200, body: { ok: true, commit: 'a'.repeat(40) } }]
  previous({ ping: 'success', 'deep-app': 'failure', 'deep-engine': 'success' })
  let r = await runJob('ping', env); assert.equal(r.code, 0, r.out); assert.equal(sentNow().length, before, 'no BACK UP for a deep check')
  previous({ ping: 'failure', 'deep-app': 'failure', 'deep-engine': 'success' })
  r = await runJob('ping', env); assert.equal(r.code, 0, r.out)
  let s = sentNow().slice(before); assert.equal(s.length, 1); assert.match(s[0], /^dazl\.ai is BACK UP/)
  // and down is still told once, then hourly
  queue['/health'] = [{ status: 500, body: {} }]
  previous({ ping: 'success', 'deep-app': 'failure', 'deep-engine': 'success' })
  r = await runJob('ping', env); assert.equal(r.code, 1, r.out); s = sentNow().slice(before); assert.equal(s.length, 2); assert.match(s[1], /^dazl\.ai is DOWN .*HTTP 500/)
  previous({ ping: 'failure', 'deep-app': 'success', 'deep-engine': 'success' })
  r = await runJob('ping', env); assert.equal(r.code, 1, r.out); assert.equal(sentNow().length, before + 2, 'already told this hour')
  previous({ ping: 'failure', 'deep-app': 'success', 'deep-engine': 'success' }, '2026-12-07T09')
  r = await runJob('ping', env); s = sentNow().slice(before); assert.equal(s.length, 3); assert.match(s[2], /^dazl\.ai is STILL DOWN/)
})

// review: an answer with no body at all must never read as green
test('an empty answer is UNREADABLE whatever its status, and cannot cancel a red answer before it', tools, async () => {
  const before = sentNow().length
  previous(allGreen)
  for (const status of [200, 204, 301, 404, 503]) {
    queue['/engine'] = [{ status, body: '' }]
    const r = await deep('engine'); assert.equal(r.code, 1, `${status}: ${r.out}`)
  }
  queue['/engine'] = [{ status: 200, body: ' \n' }]; let r = await deep('engine'); assert.equal(r.code, 1, r.out)
  // two documents in one answer are not one green answer
  queue['/engine'] = [{ status: 200, body: `${JSON.stringify(engineGreen())}\n${JSON.stringify(red(engineGreen(), 'workers', {}))}` }]; r = await deep('engine'); assert.equal(r.code, 1, r.out)
  const s = sentNow().slice(before).map(x => x.replace(/ \(10:07 UTC\).*$/, ''))
  assert.deepEqual(s, [...[200, 204, 301, 404, 503].map(c => `dazl lead engine deep health is UNREADABLE: HTTP ${c} ${c === 200 ? 'but' : 'and'} the answer is not a JSON object`),
    'dazl lead engine deep health is UNREADABLE: HTTP 200 but the answer is not a JSON object', 'dazl lead engine deep health is UNREADABLE: HTTP 200 but the answer is not a JSON object'])
  queue['/app'] = [{ status: 503, body: red(appGreen(), 'db_write', { reason: 'error' }) }, { status: 200, body: '' }, { status: 200, body: '' }]
  r = await deep('app'); assert.equal(r.code, 1, r.out); assert.match(sentNow().at(-1)!, /^dazl app deep health is UNREADABLE/)
})

test('the stuck count is written as a whole number, never as the digits the answer carried', tools, async () => {
  previous(allGreen)
  queue['/app'] = [{ status: 503, body: '{"ok":false,"checks":{"scan_progress":{"ok":false,"reason":"stuck","stuck":7.0000000000000000000000000000000000000000000000004242424242}}}' }]
  let r = await deep('app'); assert.equal(r.code, 1, r.out); assert.ok(!r.out.includes('4242')); assert.match(sentNow().at(-1)!, /RED: no scan has progressed \(7 stuck past the limit\) \(10:07/)
  queue['/app'] = [{ status: 503, body: '{"ok":false,"checks":{"scan_progress":{"ok":false,"reason":"stuck","stuck":1e3}}}' }]
  r = await deep('app'); assert.match(sentNow().at(-1)!, /\(1000 stuck past the limit\)/)
  queue['/app'] = [{ status: 503, body: '{"ok":false,"checks":{"scan_progress":{"ok":false,"reason":"stuck","stuck":2.5}}}' }]
  r = await deep('app'); assert.match(sentNow().at(-1)!, /RED: no scan has progressed \(10:07/)
})

test('when the previous run cannot be read, a red check is told in the first run of an hour only, not every five minutes', tools, async () => {
  const before = sentNow().length
  queue['/app'] = [{ status: 503, body: red(appGreen(), 'db_write', { reason: 'error' }) }]
  queue['/health'] = [{ status: 500, body: {} }]
  for (const now of ['10:07', '10:12', '10:57']) {
    let r = await deep('app', { GH_FAIL: '1', FAKE_NOW: now }); assert.equal(r.code, 1, r.out); assert.match(r.out, /previous run could not be read/)
    r = await runJob('ping', { HEALTH_URL: `${base}/health`, TEST_ALERT: 'false', GH_FAIL: '1', FAKE_NOW: now }); assert.equal(r.code, 1, r.out)
  }
  assert.equal(sentNow().length, before, 'nothing outside the first five minutes of an hour')
  let r = await deep('app', { GH_FAIL: '1', FAKE_NOW: '11:03' }); assert.equal(r.code, 1, r.out)
  r = await runJob('ping', { HEALTH_URL: `${base}/health`, TEST_ALERT: 'false', GH_FAIL: '1', FAKE_NOW: '11:03' }); assert.equal(r.code, 1, r.out)
  const s = sentNow().slice(before); assert.equal(s.length, 2, r.out); assert.match(s[0], /^dazl app deep health is RED: database write failed \(11:03 UTC\)/); assert.match(s[1], /^dazl\.ai is DOWN \(11:03 UTC\)/)
  // green with an unreadable previous run: nothing to say
  queue['/app'] = [{ status: 200, body: appGreen() }]
  r = await deep('app', { GH_FAIL: '1', FAKE_NOW: '11:03' }); assert.equal(r.code, 0, r.out); assert.equal(sentNow().length, before + 2)
})

test('"Off" with any case or spaces switches the engine job off; an address that is not https is told, not asked', tools, async () => {
  const before = sentNow().length
  previous(allGreen)
  for (const v of ['Off', ' off ', 'OFF']) { const r = await deep('engine', { DEEP_URL: v }); assert.equal(r.code, 0, r.out); assert.match(r.out, /switched off/) }
  const r = await deep('engine', { DEEP_URL: `http://engine.example/${LEAK}` }); assert.equal(r.code, 1, r.out); assert.ok(!r.out.includes(LEAK))
  const s = sentNow().slice(before); assert.equal(s.length, 1); assert.match(s[0], /^dazl lead engine deep health is UNREACHABLE: the address is not an https address \(10:07/)
})
