// dazl-qa#31/#32: ops/offhost-aws, the off-server uptime check that runs in AWS (one Lambda a minute, email through SNS).
// The Lambda's code is ops/offhost-aws/index.js; the template carries a copy of it (comments and indentation removed),
// which `node ops/offhost-aws/embed.mjs` writes. Local stand-in servers only: no AWS, no outside network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

type State = Record<string, { fails: number; since: number; alerted: number }> & { _ran?: number }
type Result = { id: string; url: string; what: string | null }
type Io = { get: () => Promise<string>; put: (v: string) => Promise<void>; say: (text: string) => Promise<void>; check: (url: string, rule: string, ms: number) => Promise<string | null>; now: () => number }
type Probe = {
  scrub: (s: string) => string
  judge: (rule: string, status: number, text: string) => string | null
  check: (url: string, rule: string, ms: number) => Promise<string | null>
  decide: (prev: State, results: Result[], now: number, cfg: { failures: number; remindMin: number }) => { next: State; out: string[] }
  run: (env: Record<string, string>, io: Io) => Promise<Record<string, unknown>>
}
type Req = { url: string; body: string } | null
type AlertIo = { secret: () => Promise<string>; get: (name: string) => Promise<string>; put: (name: string, v: string) => Promise<void>; fetch: (url: string, init: { method: string; body: string; redirect: string; headers: Record<string, string> }) => Promise<{ status: number }>; now: () => number }
type Alert = {
  alertRequest: (url: string | undefined, payload: Record<string, unknown>, text: string) => Req
  run: (event: unknown, env: Record<string, string>, io: AlertIo) => Promise<Record<string, unknown>>
  forget: () => void
}
const dir = new URL('../../ops/offhost-aws/', import.meta.url)
const template = readFileSync(new URL('template.yaml', dir), 'utf8')
const tmp = mkdtempSync(path.join(tmpdir(), 'offhost-aws-'))
test.after(() => rmSync(tmp, { recursive: true, force: true }))
// The code under test is what would be deployed: the inline code the template carries for each function.
function inline(file: string): string {
  const m = new RegExp(`^( +)# code: ${file}\\n\\1ZipFile: \\|\\n((?:\\1 {2}.*\\n)+)`, 'm').exec(template)
  assert.ok(m, `no inline code for ${file} in the template`)
  return m[2].split('\n').map(l => l.slice(m[1].length + 2)).join('\n')
}
function load<T>(file: string): T {
  const copy = path.join(tmp, file)
  writeFileSync(copy, inline(file))
  return createRequire(import.meta.url)(copy) as T
}
const probe = load<Probe>('index.js'), alert = load<Alert>('alert.js')
// what a real alert address looks like; no part of it may reach a log, an error or a message
const BOT = '8123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', TELEGRAM = `https://api.telegram.org/bot${BOT}/sendMessage?chat_id=-1001234567890`

const MIN = 60_000, T0 = Date.UTC(2026, 11, 8, 10, 0)
const cfg = { failures: 3, remindMin: 60 }
const URLS = { app: 'https://dazl.ai/api/health', deep: 'https://dazl.ai/api/health/deep', engine: 'https://api.dazl.ai/dazl/health/deep' }
const results = (what: string | null, id = 'app'): Result[] => [{ id, url: URLS[id as keyof typeof URLS], what }]
// runs `whats` one minute apart from an empty state; answers every run's messages
function minutes(whats: (string | null)[], from: State = {}) {
  let state = from
  const sent: string[][] = []
  whats.forEach((what, i) => { const r = probe.decide(state, results(what), T0 + i * MIN, cfg); state = r.next; sent.push(r.out) })
  return { state, sent }
}

test('streak: nothing is sent before FailuresBeforeAlert runs in a row, and one healthy run starts the count again', () => {
  const two = minutes(['HTTP 503: ""', 'HTTP 503: ""'])
  assert.deepEqual(two.sent, [[], []])
  assert.deepEqual(two.state, { app: { fails: 2, since: T0, alerted: 0 } })
  const broken = minutes(['HTTP 503: ""', 'HTTP 503: ""', null, 'HTTP 503: ""', 'HTTP 503: ""'])
  assert.deepEqual(broken.sent, [[], [], [], [], []])
  assert.deepEqual(broken.state.app, { fails: 2, since: T0 + 3 * MIN, alerted: 0 })
})

test('alert once: the third failed run sends one message in plain words, the runs after it send nothing', () => {
  const r = minutes(Array(10).fill('HTTP 503: "{\\"ok\\":false}"'))
  assert.deepEqual(r.sent.map(s => s.length), [0, 0, 1, 0, 0, 0, 0, 0, 0, 0])
  assert.equal(r.sent[2][0], 'dazl DOWN: app health (https://dazl.ai/api/health)\nNot healthy since 2026-12-08 10:00 UTC (3 checks in a row).\nWhat answered: HTTP 503: "{\\"ok\\":false}"\nLook at: https://dazl.ai/api/health')
})

test('reminder: one STILL DOWN message every ReminderMinutes while it stays down', () => {
  const r = minutes(Array(125).fill('nothing within 10 s'))
  const at = r.sent.flatMap((s, i) => s.map(m => `${i}:${m.split(' (')[0]}`))
  assert.deepEqual(at, ['2:dazl DOWN: app health', '62:dazl STILL DOWN: app health', '122:dazl STILL DOWN: app health'])
  assert.match(r.sent[62][0], /^dazl STILL DOWN: app health \(https:\/\/dazl\.ai\/api\/health\)\nNot healthy since 2026-12-08 10:00 UTC \(63 checks in a row\)\.\nWhat answered: nothing within 10 s\n/)
})

test('recovery once: one BACK UP message after an alerted outage, none after a short blip, none on later healthy runs', () => {
  const r = minutes(['x', 'x', 'x', 'x', null, null, null])
  assert.deepEqual(r.sent.map(s => s.length), [0, 0, 1, 0, 1, 0, 0])
  assert.equal(r.sent[4][0], 'dazl BACK UP: app health (https://dazl.ai/api/health)\nHealthy again at 2026-12-08 10:04 UTC. It was not healthy since 2026-12-08 10:00 UTC.\nLook at: https://dazl.ai/api/health')
  assert.deepEqual(r.state, {})
  assert.deepEqual(minutes(['x', 'x', null, null]).sent, [[], [], [], []])
})

test('each check keeps its own count and its own name', () => {
  const all: Result[] = [...results('x', 'app'), ...results(null, 'deep'), ...results('y', 'engine')]
  let state: State = { app: { fails: 2, since: T0, alerted: 0 }, deep: { fails: 9, since: T0, alerted: T0 } }
  const r = probe.decide(state, all, T0 + 9 * MIN, cfg); state = r.next
  assert.deepEqual(r.out.map(m => m.split(' (')[0]), ['dazl DOWN: app health', 'dazl BACK UP: app deep health'])
  assert.deepEqual(Object.keys(state), ['app', 'engine'])
  assert.equal(state.engine.fails, 1)
})

test('a state that is not what this code wrote starts clean instead of throwing', () => {
  const r = probe.decide({ app: 'nonsense', deep: { fails: 'x' } } as unknown as State, results('x'), T0, cfg)
  assert.deepEqual(r.next.app, { fails: 1, since: T0, alerted: 0 })
})

test('healthy: 200 with {"ok":true}; a 200 with unhealthy JSON, another status or a page that is not JSON is down', () => {
  assert.equal(probe.judge('http', 200, '{"ok":true,"commit":"abc"}'), null)
  assert.equal(probe.judge('http', 200, '{"ok":false}'), 'HTTP 200: "{"ok":false}"')
  assert.equal(probe.judge('http', 200, '{"ok":"true"}'), 'HTTP 200: "{"ok":"true"}"')
  assert.equal(probe.judge('http', 200, '<html>hello</html>'), 'HTTP 200: "<html>hello</html>"')
  assert.equal(probe.judge('http', 200, '[]'), 'HTTP 200: "[]"')
  assert.equal(probe.judge('http', 503, '{"ok":true}'), 'HTTP 503: "{"ok":true}"')
  assert.equal(probe.judge('http', 502, ''), 'HTTP 502: ""')
})

test('deep healthy: the rules of ops/uptime/probe.mjs (200, ok, and every listed component ok)', () => {
  const ok = { ok: true, checks: { db_write: { ok: true }, scan_progress: { ok: true }, provider_credential: { ok: true } } }
  assert.equal(probe.judge('deep', 200, JSON.stringify(ok)), null)
  // a component is not ok: named, whatever the top-level ok says
  const red = { ok: true, checks: { db_write: { ok: false, reason: 'timeout' }, workers: { ok: true }, credential: null } }
  assert.match(probe.judge('deep', 200, JSON.stringify(red)) ?? '', /^HTTP 200, not ok: db_write, credential: "/)
  assert.match(probe.judge('deep', 503, JSON.stringify({ ok: false, checks: { workers: { ok: false } } })) ?? '', /^HTTP 503, not ok: workers: "/)
  // every component ok but the answer is not: down
  assert.match(probe.judge('deep', 200, JSON.stringify({ ...ok, ok: false })) ?? '', /^HTTP 200: "/)
  assert.match(probe.judge('deep', 503, JSON.stringify(ok)) ?? '', /^HTTP 503: "/)
  // no component states (the plain health answer, a proxy page): down
  assert.equal(probe.judge('deep', 200, '{"ok":true}'), 'HTTP 200: "{"ok":true}"')
  assert.equal(probe.judge('deep', 200, '{"ok":true,"checks":{}}'), 'HTTP 200: "{"ok":true,"checks":{}}"')
  assert.equal(probe.judge('deep', 200, '{"ok":true,"checks":[{"ok":true}]}'), 'HTTP 200: "{"ok":true,"checks":[{"ok":true}]}"')
  // a component name is never quoted unless it is a plain word
  assert.match(probe.judge('deep', 200, JSON.stringify({ ok: true, checks: { 'Bearer abc\n': { ok: false } } })) ?? '', /^HTTP 200, not ok: unnamed: "/)
})

test('the same answers are healthy or not for both probes (ops/uptime/probe.mjs reads them the same way)', async () => {
  const answers: [number, string][] = [
    [200, '{"ok":true,"checks":{"db_write":{"ok":true}}}'], [200, '{"ok":true,"checks":{"db_write":{"ok":false}}}'], [200, '{"ok":false,"checks":{"db_write":{"ok":true}}}'],
    [503, '{"ok":true,"checks":{"db_write":{"ok":true}}}'], [200, '{"ok":true}'], [200, '{"ok":true,"checks":{}}'], [200, '{"ok":true,"checks":{"new_thing":{"ok":false}}}'],
    [200, '{"ok":true,"checks":{"database":{"ok":false,"why":"a check is still under way"}}}'], [200, 'not json'], [200, '{"ok":true,"checks":{"db_write":[]}}'], [200, '{"ok":true,"checks":{"db_write":{"ok":1}}}'],
  ]
  let n = 0
  const server = createServer((_req, res) => { const [status, body] = answers[n]; res.writeHead(status); res.end(body) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
    for (n = 0; n < answers.length; n++) {
      // (spawn, not spawnSync: the stand-in server lives in this process and has to answer)
      const exit = await new Promise<number | null>(r => spawn(process.execPath, [fileURLToPath(new URL('../../ops/uptime/probe.mjs', import.meta.url)), '--state', path.join(tmp, `s${n}.json`), '--check', `x=${url}=deep`], { stdio: 'ignore', env: { ...process.env, OPS_ALERT_WEBHOOK_URL: '', UPTIME_ALERT_CMD: '', UPTIME_ENGINE_DEEP_URL: '' } }).on('close', r))
      assert.ok(exit === 0 || exit === 1, `the other probe: exit ${exit}`)
      assert.equal(probe.judge('deep', answers[n][0], answers[n][1]) === null, exit === 0, `answer ${n}: ${answers[n][1]} (the other probe: exit ${exit})`)
    }
  } finally { server.close() }
})

test('what answered: the first 200 characters, with anything that looks like a token or a key removed', () => {
  const secrets = ['sk-ant-api03-AbCdEf0123456789', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'AKIAIOSFODNN7EXAMPLE', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV', '8123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', 'hunter2', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY']
  const body = JSON.stringify({ ok: false, error: `upstream said Bearer ${secrets[0]}`, github_token: secrets[1], aws: secrets[2], jwt: secrets[3], url: `https://api.telegram.org/bot${secrets[4]}/sendMessage`, password: secrets[5], note: `secret=${secrets[6]}` })
  const out = probe.judge('http', 500, body) ?? ''
  for (const s of secrets) assert.ok(!out.includes(s) && !out.includes(s.slice(0, 12)) && !out.includes(s.slice(-12)), `${s} is still in: ${out}`)
  assert.match(out, /^HTTP 500: "\{"ok":false,"error":"upstream said Bearer \[removed\]/)
  // a Telegram bot address (the alert destination itself, should an answer ever echo one): no part of the token stays
  const tg = probe.judge('http', 500, `{"ok":false,"error":"POST ${TELEGRAM} failed"}`) ?? ''
  assert.ok(!tg.includes('AAHdq') && !tg.includes('8123456789') && !tg.includes('PALDsaw'), tg)
  assert.ok(!probe.scrub(`x bot${BOT} y`).includes('8123456789'))
  // plain answers are left readable, and the component names of a deep answer are not mistaken for keys
  assert.equal(probe.scrub('{"ok":false,"checks":{"provider_credential":{"ok":false,"reason":"missing"},"credential":{"ok":true}}}'), '{"ok":false,"checks":{"provider_credential":{"ok":false,"reason":"missing"},"credential":{"ok":true}}}')
  assert.equal(probe.scrub('<html>\n  <h1>502 Bad Gateway</h1>\n</html>'), '<html> <h1>502 Bad Gateway</h1> </html>')
  // 200 characters at most, cut after the removal so no part of a key is left at the edge
  const long = probe.scrub(`${'a b '.repeat(48)}token: ${secrets[1]}`)
  assert.equal(long.length, 200)
  assert.ok(!long.includes('ghp_'), long)
})

// one stand-in server per test: `answer` decides what it says
async function standIn(answer: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(answer)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close() } }
}

test('timeout: an address that does not answer in time, or stalls in the middle of its answer, is down', async () => {
  const s = await standIn((req, res) => { if (req.url === '/stall') { res.writeHead(200); res.write('{"ok":') } })
  try {
    const t = Date.now()
    assert.equal(await probe.check(`${s.url}/hang`, 'http', 300), 'nothing within 0.3 s')
    assert.equal(await probe.check(`${s.url}/stall`, 'http', 300), 'nothing within 0.3 s')
    assert.ok(Date.now() - t < 5000)
  } finally { s.close() }
})

test('a redirect is not followed: the address is down, and the place it points to is never asked', async () => {
  let asked = 0
  const other = await standIn((_req, res) => { asked++; res.writeHead(200); res.end('{"ok":true}') })
  const s = await standIn((_req, res) => { res.writeHead(302, { location: `${other.url}/api/health` }); res.end('moved') })
  try {
    assert.equal(await probe.check(`${s.url}/api/health`, 'http', 2000), 'HTTP 302: "moved"')
    assert.equal(asked, 0)
    assert.equal(await probe.check(`${other.url}/api/health`, 'http', 2000), null)
  } finally { s.close(); other.close() }
})

test('nothing listening: the address is down, said without the error text', async () => {
  const s = await standIn(() => {}); s.close()
  assert.match(await probe.check(s.url, 'http', 2000) ?? '', /^nothing: connection failed( \([A-Z_0-9]+\))?$/)
})

// one run of the probe function with stand-ins for AWS: what it read, wrote and said
function harness(state: string, what: Record<string, string | null>, opts: { sayFails?: boolean; now?: number } = {}) {
  const log = { put: [] as string[], said: [] as string[], asked: [] as string[] }
  const io: Io = {
    get: async () => state,
    put: async v => { log.put.push(v) },
    say: async text => { if (opts.sayFails) throw new Error('the alert was not sent'); log.said.push(text) },
    check: async (url, rule, ms) => { log.asked.push(`${url} ${rule} ${ms}`); return what[url] ?? null },
    now: () => opts.now ?? T0,
  }
  const env = { URL_APP: URLS.app, URL_DEEP: URLS.deep, URL_ENGINE: URLS.engine, FAILURES: '3', REMIND: '60' }
  return { log, run: () => probe.run(env, io) }
}

test('a run asks the three addresses (10 s each); all healthy: says nothing, and records that it ran at most every 5 minutes', async () => {
  const first = harness('{}', {})
  await first.run()
  assert.deepEqual(first.log.asked, [`${URLS.app} http 10000`, `${URLS.deep} deep 10000`, `${URLS.engine} deep 10000`])
  assert.deepEqual(first.log, { put: [JSON.stringify({ _ran: T0 })], said: [], asked: first.log.asked })
  const soon = harness(JSON.stringify({ _ran: T0 }), {}, { now: T0 + 4 * MIN })
  await soon.run()
  assert.deepEqual(soon.log.put, [])
  const later = harness(JSON.stringify({ _ran: T0 }), {}, { now: T0 + 5 * MIN })
  await later.run()
  assert.deepEqual(later.log.put, [JSON.stringify({ _ran: T0 + 5 * MIN })])
})

test('a run: the whole server off is ONE message for the three checks, and the state is written after it was sent', async () => {
  const two = (id: string) => [id, { fails: 2, since: T0 - 2 * MIN, alerted: 0 }]
  const before = JSON.stringify(Object.fromEntries(['app', 'deep', 'engine'].map(two)))
  const down = { [URLS.app]: 'nothing within 10 s', [URLS.deep]: 'nothing within 10 s', [URLS.engine]: 'HTTP 503, not ok: workers: "x"' }
  const h = harness(before, down)
  await h.run()
  assert.equal(h.log.said.length, 1)
  assert.match(h.log.said[0], /^dazl DOWN: app health [\s\S]*\n\ndazl DOWN: app deep health [\s\S]*\n\ndazl DOWN: lead engine deep health \(https:\/\/api\.dazl\.ai\/dazl\/health\/deep\)\nNot healthy since 2026-12-08 09:58 UTC \(3 checks in a row\)\.\nWhat answered: HTTP 503, not ok: workers: "x"\nLook at: https:\/\/api\.dazl\.ai\/dazl\/health\/deep\n\n/)
  assert.match(h.log.said[0], /Checked from AWS, outside the server/)
  const wrote = JSON.parse(h.log.put[0]) as State
  assert.deepEqual(['app', 'deep', 'engine'].map(id => [wrote[id].fails, wrote[id].alerted]), [[3, T0], [3, T0], [3, T0]])
  assert.equal(wrote._ran, T0)
  // a message that could not be sent is an error, the state is not written (so the run does not count as complete:
  // the self-check tells), and the same message is owed again next run
  const failing = harness(before, down, { sayFails: true })
  await assert.rejects(failing.run(), /the alert was not sent/)
  assert.deepEqual(failing.log.put, [])
})

test('a run with an unreadable state starts clean', async () => {
  const h = harness('not json', { [URLS.app]: 'HTTP 500: ""' })
  await h.run()
  assert.deepEqual(JSON.parse(h.log.put[0]), { app: { fails: 1, since: T0, alerted: 0 }, _ran: T0 })
})

// ---- the alert function: the only one that knows the alert address ----

test('the request for an alert address is the one ops/uptime/probe.mjs builds (the same function, kept in step)', () => {
  // the function's text, from its name to the brace that closes it, without indentation and comment lines
  const fn = (src: string) => {
    const at = src.indexOf('function alertRequest(')
    assert.ok(at >= 0, 'no alertRequest')
    let depth = 0, end = at
    for (; end < src.length; end++) { if (src[end] === '{') depth++; else if (src[end] === '}' && --depth === 0) break }
    return src.slice(at, end + 1).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('//')).join('\n')
  }
  assert.equal(fn(inline('alert.js')), fn(readFileSync(new URL('../../ops/uptime/probe.mjs', import.meta.url), 'utf8')))
  // and what it builds: Telegram gets { chat_id, text } at the address without its query; any other https address gets JSON with `text`
  assert.deepEqual(alert.alertRequest(TELEGRAM, { type: 'uptime' }, 'hello'), { url: `https://api.telegram.org/bot${BOT}/sendMessage`, body: JSON.stringify({ chat_id: -1001234567890, text: 'hello', disable_web_page_preview: true }) })
  assert.deepEqual(alert.alertRequest('https://hooks.example.com/x', { type: 'uptime' }, 'hello'), { url: 'https://hooks.example.com/x', body: JSON.stringify({ text: 'hello', type: 'uptime' }) })
  for (const bad of [undefined, '', 'http://hooks.example.com/x', 'https://api.telegram.org/bot1:a/getMe?chat_id=1', `https://api.telegram.org/bot${BOT}/sendMessage`, 'not a url']) assert.equal(alert.alertRequest(bad, {}, 'x'), null)
})

// one invocation of the alert function with stand-ins for AWS and for the destination
function alerter(opts: { secret?: string; status?: number; throws?: Error; params?: Record<string, string>; now?: number } = {}) {
  const params: Record<string, string> = { '/s/state': '{}', '/s/selfcheck': '0', ...opts.params }
  const log = { secretReads: 0, posts: [] as { url: string; body: Record<string, unknown>; redirect: string; method: string }[], lines: [] as string[] }
  const io: AlertIo = {
    secret: async () => { log.secretReads++; return opts.secret ?? `${TELEGRAM}\n` },
    get: async name => params[name],
    put: async (name, v) => { params[name] = v },
    fetch: async (url, init) => { log.posts.push({ url, body: JSON.parse(init.body) as Record<string, unknown>, redirect: init.redirect, method: init.method }); if (opts.throws) throw opts.throws; return { status: opts.status ?? 200 } },
    now: () => opts.now ?? T0,
  }
  const env = { STATE: '/s/state', TOLD: '/s/selfcheck', REMIND: '60', PROBE: 'dazl-offhost-uptime-probe' }
  // everything the function prints while it runs is kept, to look for the address in it
  const run = async (event: unknown) => {
    const real = { log: console.log, error: console.error, warn: console.warn }
    console.log = console.error = console.warn = (...a: unknown[]) => { log.lines.push(a.map(String).join(' ')) }
    try { return await alert.run(event, env, io) } finally { Object.assign(console, real) }
  }
  return { log, params, run }
}
const leaks = (s: string) => s.includes('AAHdq') || s.includes('8123456789') || s.includes('PALDsaw') || s.includes('1001234567890')

test('an alert is posted to the address the SecureString holds, read once for the life of the container', async () => {
  alert.forget()
  const a = alerter()
  assert.deepEqual(await a.run({ text: 'dazl DOWN: app health' }), { sent: true })
  assert.deepEqual(await a.run({ text: 'dazl BACK UP: app health' }), { sent: true })
  assert.equal(a.log.secretReads, 1)
  assert.deepEqual(a.log.posts.map(p => [p.method, p.url, p.redirect, p.body.text, p.body.chat_id]), [
    ['POST', `https://api.telegram.org/bot${BOT}/sendMessage`, 'error', 'dazl DOWN: app health', -1001234567890],
    ['POST', `https://api.telegram.org/bot${BOT}/sendMessage`, 'error', 'dazl BACK UP: app health', -1001234567890]])
  assert.ok(!a.log.lines.some(leaks), a.log.lines.join('\n'))
  // nothing to say is a mistake of the caller, not a message
  await assert.rejects(a.run({}), /no text/)
  assert.equal(a.log.posts.length, 2)
})

test('the test event sends one test message', async () => {
  alert.forget()
  const a = alerter()
  assert.deepEqual(await a.run({ test: true }), { sent: true })
  assert.equal(a.log.posts.length, 1)
  assert.match(String(a.log.posts[0].body.text), /^dazl test alert from the off-server check \(AWS\) at 2026-12-08 10:00 UTC: alerts reach this destination\. Nothing is wrong\.$/)
})

test('an alert that is not delivered is an error that never carries the address, and the address is read again next time', async () => {
  // the destination's own error text names the address: it must not come through
  const cases: [Parameters<typeof alerter>[0], RegExp][] = [
    [{ status: 401 }, /^alert not delivered \(HTTP 401\)$/],
    [{ throws: Object.assign(new TypeError(`fetch failed: POST ${TELEGRAM}`), { cause: { code: 'ECONNRESET', message: TELEGRAM } }) }, /^alert not delivered \(TypeError\)$/],
    [{ secret: 'http://not-https.example.com/hook?token=abcdef0123456789abcdef' }, /^no usable alert destination/],
    [{ secret: `https://api.telegram.org/bot${BOT}/sendMessage` }, /^no usable alert destination/],
  ]
  for (const [opts, want] of cases) {
    alert.forget()
    const a = alerter(opts)
    let err: unknown
    try { await a.run({ text: 'x' }) } catch (e) { err = e }
    assert.ok(err instanceof Error, 'no error')
    assert.match(err.message, want)
    const shown = `${err.message}\n${err.stack}\n${JSON.stringify(err, Object.getOwnPropertyNames(err))}\n${a.log.lines.join('\n')}`
    assert.ok(!leaks(shown) && !shown.includes('abcdef0123456789'), shown)
    await assert.rejects(a.run({ text: 'x' }))
    assert.equal(a.log.secretReads, 2)
  }
})

test('self-check: says once when the probe has not completed a run for over 10 minutes, reminds, and says once when it runs again', async () => {
  alert.forget()
  const fresh = alerter({ params: { '/s/state': JSON.stringify({ _ran: T0 - 10 * MIN }) } })
  assert.deepEqual(await fresh.run({ selfcheck: true }), { selfcheck: 'ok' })
  assert.equal(fresh.log.posts.length, 0)
  assert.equal(fresh.log.secretReads, 0)

  const texts = (a: ReturnType<typeof alerter>) => a.log.posts.map(p => String(p.body.text))
  const params = { '/s/state': JSON.stringify({ _ran: T0 - 11 * MIN, app: { fails: 1, since: 1, alerted: 0 } }) } as Record<string, string>
  const at = async (minutes: number) => { const a = alerter({ params, now: T0 + minutes * MIN }); const r = await a.run({ selfcheck: true }); Object.assign(params, a.params); return { r, said: texts(a) } }
  const first = await at(0)
  assert.deepEqual(first.r, { selfcheck: 'stale' })
  assert.deepEqual(first.said, ['dazl uptime check (AWS) is NOT RUNNING: its last complete run was 2026-12-08 09:49 UTC. Nothing is watching production from outside the server. Look at the log group /aws/lambda/dazl-offhost-uptime-probe'])
  assert.equal(params['/s/selfcheck'], String(T0))
  // every 10 minutes after that: nothing until ReminderMinutes have passed
  for (const m of [10, 20, 30, 40, 50]) assert.deepEqual((await at(m)).said, [], `minute ${m}`)
  assert.match((await at(60)).said[0], /^dazl uptime check \(AWS\) is STILL NOT RUNNING: its last complete run was 2026-12-08 09:49 UTC\./)
  assert.deepEqual((await at(70)).said, [])
  // the probe runs again
  params['/s/state'] = JSON.stringify({ _ran: T0 + 79 * MIN })
  const back = await at(80)
  assert.deepEqual(back.r, { selfcheck: 'ok' })
  assert.deepEqual(back.said, ['dazl uptime check (AWS) is RUNNING again (2026-12-08 11:20 UTC).'])
  params['/s/state'] = JSON.stringify({ _ran: T0 + 89 * MIN })
  assert.deepEqual((await at(90)).said, [])
})

test('self-check: a state that was never written, or cannot be read, counts as not running; an undelivered message is owed again', async () => {
  alert.forget()
  for (const state of ['{}', 'not json', '{"_ran":"x"}']) {
    const a = alerter({ params: { '/s/state': state } })
    assert.deepEqual(await a.run({ selfcheck: true }), { selfcheck: 'stale' })
    assert.match(String(a.log.posts[0].body.text), /NOT RUNNING: its last complete run was never\./)
  }
  alert.forget()
  const a = alerter({ params: { '/s/state': '{}' }, status: 500 })
  await assert.rejects(a.run({ selfcheck: true }), /alert not delivered \(HTTP 500\)/)
  assert.equal(a.params['/s/selfcheck'], '0')
})

test('the template: carries exactly the code in index.js and alert.js, within the size CloudFormation takes inline', () => {
  const built = spawnSync(process.execPath, [fileURLToPath(new URL('embed.mjs', dir)), '--check'], { encoding: 'utf8' })
  assert.equal(built.status, 0, built.stdout + built.stderr)
  for (const f of ['index.js', 'alert.js']) {
    const code = inline(f)
    assert.ok(code.length <= 4096, `${f}: inline code is ${code.length} characters (CloudFormation takes 4096)`)
    assert.match(code, /exports\.handler = /)
  }
})

test('the template: no SNS, no email, no address; the alert address is only ever the NAME of a SecureString', () => {
  assert.ok(!/sns|AlertEmail|Subscription|AWS::CloudWatch::Alarm|AlarmActions/i.test(template), 'SNS, an email parameter or an alarm is still in the template')
  assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[a-z]{2,}/.test(template.replace(/@aws-sdk\/client-[a-z]+/g, '')), 'an email address in the template')
  assert.ok(!/api\.telegram\.org\/bot\d/.test(template) && !/hooks\.slack\.com\/services\/\w/.test(template), 'an alert address in the template')
  assert.match(template, /AlertUrlParameter:\n(?: {4}.*\n)*? {4}Default: \/dazl\/offhost-uptime\/alert-url\n/)
  // a plain String holding the name: never AWS::SSM::Parameter::Value<...> (CloudFormation would read the value) and never a dynamic reference
  assert.match(template, /AlertUrlParameter:\n {4}Type: String\n/)
  assert.ok(!/AWS::SSM::Parameter::Value|resolve:ssm|resolve:secretsmanager/.test(template))
  assert.ok(!/OPS_ALERT_WEBHOOK_URL: /.test(template), 'the address must not be a function environment variable')
  for (const d of ['https://dazl.ai/api/health', 'https://dazl.ai/api/health/deep', 'https://api.dazl.ai/dazl/health/deep']) assert.ok(template.includes(`Default: ${d}\n`), d)
  assert.match(template, /FailuresBeforeAlert:\n(?: {4}.*\n)*? {4}Default: 3\n/)
  assert.match(template, /ReminderMinutes:\n(?: {4}.*\n)*? {4}Default: 60\n/)
  assert.equal(template.match(/RetentionInDays: 30\n/g)?.length, 2)
  assert.match(template, /ScheduleExpression: rate\(1 minute\)\n/)
  assert.match(template, /ScheduleExpression: rate\(10 minutes\)\n(?: {6,}.*\n)*? {10}Input: '\{"selfcheck":true\}'\n/)
})

test('the template: least privilege (the probe cannot read the address; decrypting is only through SSM with its AWS-managed key)', () => {
  const role = (name: string) => { const m = new RegExp(`^  ${name}:\\n((?:    .*\\n|\\n)+)`, 'm').exec(template); assert.ok(m, name); return m[1] }
  const probeRole = role('ProbeRole'), alertRole = role('AlertRole')
  for (const r of [probeRole, alertRole]) assert.ok(!/Action: ['"]?\*|Resource: ['"]?\*['"]?\n|ManagedPolicyArns|Action:.*:\*|- \w+:\*\n/.test(r), 'a wildcard in a role')
  assert.ok(!/AlertUrlParameter|kms:|WithDecryption/.test(probeRole), 'the probe role can reach the alert address')
  assert.deepEqual([...probeRole.matchAll(/^ +- (\w+:\w+)$|Action: (\w+:\w+)$/gm)].map(m => m[1] ?? m[2]).sort(), ['lambda:InvokeFunction', 'logs:CreateLogStream', 'logs:PutLogEvents', 'ssm:GetParameter', 'ssm:PutParameter', 'sts:AssumeRole'])
  assert.deepEqual([...alertRole.matchAll(/^ +- (\w+:\w+)$|Action: (\w+:\w+)$/gm)].map(m => m[1] ?? m[2]).sort(), ['kms:Decrypt', 'logs:CreateLogStream', 'logs:PutLogEvents', 'ssm:GetParameter', 'ssm:GetParameter', 'ssm:PutParameter', 'sts:AssumeRole'])
  assert.match(alertRole, /Action: kms:Decrypt\n(?: +.*\n)*? +kms:ViaService: !Sub 'ssm\.\$\{AWS::Region\}\.amazonaws\.com'\n(?: +.*\n)*? +kms:ResourceAliases: alias\/aws\/ssm\n/)
  assert.match(alertRole, /parameter\$\{AlertUrlParameter\}'\n/)
})
