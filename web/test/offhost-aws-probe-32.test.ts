// dazl-qa#31/#32: ops/offhost-aws, the off-server uptime check that runs in AWS (one Lambda a minute, email through SNS).
// The Lambda's code is ops/offhost-aws/index.js; the template carries a copy of it (comments and indentation removed),
// which `node ops/offhost-aws/embed.mjs` writes. Local stand-in servers only: no AWS, no outside network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

type State = Record<string, { fails: number; since: number; alerted: number }>
type Result = { id: string; url: string; what: string | null }
type Msg = { subject: string; text: string }
type Io = { get: () => Promise<string>; put: (v: string) => Promise<void>; say: (subject: string, text: string) => Promise<void>; check: (url: string, rule: string, ms: number) => Promise<string | null>; now: () => number }
type Probe = {
  scrub: (s: string) => string
  judge: (rule: string, status: number, text: string) => string | null
  check: (url: string, rule: string, ms: number) => Promise<string | null>
  decide: (prev: State, results: Result[], now: number, cfg: { failures: number; remindMin: number }) => { next: State; out: Msg[] }
  run: (event: unknown, env: Record<string, string>, io: Io) => Promise<Record<string, unknown>>
}
const dir = new URL('../../ops/offhost-aws/', import.meta.url)
const probe = createRequire(import.meta.url)(fileURLToPath(new URL('index.js', dir))) as Probe
const template = readFileSync(new URL('template.yaml', dir), 'utf8')

const MIN = 60_000, T0 = Date.UTC(2026, 11, 8, 10, 0)
const cfg = { failures: 3, remindMin: 60 }
const URLS = { app: 'https://dazl.ai/api/health', deep: 'https://dazl.ai/api/health/deep', engine: 'https://api.dazl.ai/dazl/health/deep' }
const results = (what: string | null, id = 'app'): Result[] => [{ id, url: URLS[id as keyof typeof URLS], what }]
// runs `whats` one minute apart from an empty state; answers every run's messages
function minutes(whats: (string | null)[], from: State = {}) {
  let state = from
  const sent: Msg[][] = []
  whats.forEach((what, i) => { const r = probe.decide(state, results(what), T0 + i * MIN, cfg); state = r.next; sent.push(r.out) })
  return { state, sent }
}

test('streak: nothing is sent before FailuresBeforeAlert runs in a row, and one healthy run starts the count again', () => {
  const two = minutes(['HTTP 503: ""', 'HTTP 503: ""'])
  assert.deepEqual(two.sent, [[], []])
  assert.deepEqual(two.state.app, { fails: 2, since: T0, alerted: 0 })
  const broken = minutes(['HTTP 503: ""', 'HTTP 503: ""', null, 'HTTP 503: ""', 'HTTP 503: ""'])
  assert.deepEqual(broken.sent, [[], [], [], [], []])
  assert.deepEqual(broken.state.app, { fails: 2, since: T0 + 3 * MIN, alerted: 0 })
})

test('alert once: the third failed run sends one message in plain words, the runs after it send nothing', () => {
  const r = minutes(Array(10).fill('HTTP 503: "{\\"ok\\":false}"'))
  assert.deepEqual(r.sent.map(s => s.length), [0, 0, 1, 0, 0, 0, 0, 0, 0, 0])
  const m = r.sent[2][0]
  assert.equal(m.subject, 'dazl DOWN: app health')
  assert.equal(m.text, 'DOWN: app health (https://dazl.ai/api/health)\nNot healthy since 2026-12-08 10:00 UTC (3 checks in a row).\nWhat answered: HTTP 503: "{\\"ok\\":false}"\nLook at: https://dazl.ai/api/health')
})

test('reminder: one STILL DOWN message every ReminderMinutes while it stays down', () => {
  const r = minutes(Array(125).fill('nothing within 10 s'))
  const at = r.sent.flatMap((s, i) => s.map(m => `${i}:${m.subject}`))
  assert.deepEqual(at, ['2:dazl DOWN: app health', '62:dazl STILL DOWN: app health', '122:dazl STILL DOWN: app health'])
  assert.match(r.sent[62][0].text, /^STILL DOWN: app health \(https:\/\/dazl\.ai\/api\/health\)\nNot healthy since 2026-12-08 10:00 UTC \(63 checks in a row\)\.\nWhat answered: nothing within 10 s\n/)
})

test('recovery once: one BACK UP message after an alerted outage, none after a short blip, none on later healthy runs', () => {
  const r = minutes(['x', 'x', 'x', 'x', null, null, null])
  assert.deepEqual(r.sent.map(s => s.length), [0, 0, 1, 0, 1, 0, 0])
  assert.equal(r.sent[4][0].subject, 'dazl BACK UP: app health')
  assert.equal(r.sent[4][0].text, 'BACK UP: app health (https://dazl.ai/api/health)\nHealthy again at 2026-12-08 10:04 UTC. It was not healthy since 2026-12-08 10:00 UTC.\nLook at: https://dazl.ai/api/health')
  assert.deepEqual(r.state, {})
  assert.deepEqual(minutes(['x', 'x', null, null]).sent, [[], [], [], []])
})

test('each check keeps its own count and its own name', () => {
  const all: Result[] = [...results('x', 'app'), ...results(null, 'deep'), ...results('y', 'engine')]
  let state: State = { app: { fails: 2, since: T0, alerted: 0 }, deep: { fails: 9, since: T0, alerted: T0 } }
  const r = probe.decide(state, all, T0 + 9 * MIN, cfg); state = r.next
  assert.deepEqual(r.out.map(m => m.subject), ['dazl DOWN: app health', 'dazl BACK UP: app deep health'])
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
  const tmp = mkdtempSync(path.join(tmpdir(), 'offhost-aws-'))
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
  } finally { server.close(); rmSync(tmp, { recursive: true, force: true }) }
})

test('what answered: the first 200 characters, with anything that looks like a token or a key removed', () => {
  const secrets = ['sk-ant-api03-AbCdEf0123456789', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'AKIAIOSFODNN7EXAMPLE', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV', '8123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', 'hunter2', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY']
  const body = JSON.stringify({ ok: false, error: `upstream said Bearer ${secrets[0]}`, github_token: secrets[1], aws: secrets[2], jwt: secrets[3], url: `https://api.telegram.org/bot${secrets[4]}/sendMessage`, password: secrets[5], note: `secret=${secrets[6]}` })
  const out = probe.judge('http', 500, body) ?? ''
  for (const s of secrets) assert.ok(!out.includes(s) && !out.includes(s.slice(0, 12)) && !out.includes(s.slice(-12)), `${s} is still in: ${out}`)
  assert.match(out, /^HTTP 500: "\{"ok":false,"error":"upstream said Bearer \[removed\]/)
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

// one run of the Lambda with stand-ins for AWS: what it read, wrote and sent
function harness(state: string, what: Record<string, string | null>, opts: { sayFails?: boolean } = {}) {
  const log = { put: [] as string[], said: [] as Msg[], asked: [] as string[] }
  const io: Io = {
    get: async () => state,
    put: async v => { log.put.push(v) },
    say: async (subject, text) => { if (opts.sayFails) throw new Error('SNS is not answering'); log.said.push({ subject, text }) },
    check: async (url, rule, ms) => { log.asked.push(`${url} ${rule} ${ms}`); return what[url] ?? null },
    now: () => T0,
  }
  const env = { URL_APP: URLS.app, URL_DEEP: URLS.deep, URL_ENGINE: URLS.engine, FAILURES: '3', REMIND: '60' }
  return { log, run: (event: unknown = {}) => probe.run(event, env, io) }
}

test('a run asks the three addresses (10 s each) and, when all are healthy and nothing was down, sends and writes nothing', async () => {
  const h = harness('{}', {})
  await h.run()
  assert.deepEqual(h.log.asked, [`${URLS.app} http 10000`, `${URLS.deep} deep 10000`, `${URLS.engine} deep 10000`])
  assert.deepEqual(h.log, { put: [], said: [], asked: h.log.asked })
})

test('a run: the whole server off is ONE message for the three checks, and the state is written after it was sent', async () => {
  const two = (id: string) => [id, { fails: 2, since: T0 - 2 * MIN, alerted: 0 }]
  const before = JSON.stringify(Object.fromEntries(['app', 'deep', 'engine'].map(two)))
  const down = { [URLS.app]: 'nothing within 10 s', [URLS.deep]: 'nothing within 10 s', [URLS.engine]: 'HTTP 503, not ok: workers: "x"' }
  const h = harness(before, down)
  await h.run()
  assert.equal(h.log.said.length, 1)
  assert.equal(h.log.said[0].subject, 'dazl DOWN: app health (and 2 more)')
  assert.match(h.log.said[0].text, /^DOWN: app health [\s\S]*\n\nDOWN: app deep health [\s\S]*\n\nDOWN: lead engine deep health \(https:\/\/api\.dazl\.ai\/dazl\/health\/deep\)\nNot healthy since 2026-12-08 09:58 UTC \(3 checks in a row\)\.\nWhat answered: HTTP 503, not ok: workers: "x"\nLook at: https:\/\/api\.dazl\.ai\/dazl\/health\/deep\n\n/)
  assert.match(h.log.said[0].text, /checked from AWS, outside the server/)
  assert.deepEqual(Object.values(JSON.parse(h.log.put[0]) as State).map(s => [s.fails, s.alerted]), [[3, T0], [3, T0], [3, T0]])
  // a message that could not be sent is an error (the alarm on the function's errors), and is owed again next run
  const failing = harness(before, down, { sayFails: true })
  await assert.rejects(failing.run(), /SNS is not answering/)
  assert.deepEqual(failing.log.put, [])
})

test('a run with an unreadable state starts clean; the test event sends one test message and checks nothing', async () => {
  const h = harness('not json', { [URLS.app]: 'HTTP 500: ""' })
  await h.run()
  assert.deepEqual(JSON.parse(h.log.put[0]), { app: { fails: 1, since: T0, alerted: 0 } })
  const t = harness('{}', {})
  assert.deepEqual(await t.run({ test: true }), { test: 'sent' })
  assert.deepEqual([t.log.said.length, t.log.asked.length, t.log.put.length], [1, 0, 0])
  assert.match(t.log.said[0].subject, /^dazl test alert/)
  assert.match(t.log.said[0].text, /Nothing is wrong/)
})

test('the template carries exactly the tested code, within the size CloudFormation takes inline, and no address or secret', () => {
  const built = spawnSync(process.execPath, [fileURLToPath(new URL('embed.mjs', dir)), '--check'], { encoding: 'utf8' })
  assert.equal(built.status, 0, built.stdout + built.stderr)
  const m = /^( +)ZipFile: \|\n((?:\1 {2}.*\n|\n)+)/m.exec(template)
  assert.ok(m, 'no inline code in the template')
  const code = m[2].split('\n').map(l => l.slice(m[1].length + 2)).join('\n')
  assert.ok(code.length <= 4096, `inline code is ${code.length} characters (CloudFormation takes 4096)`)
  assert.match(code, /exports\.handler = /)
  assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[a-z]{2,}/.test(template.replace(/@aws-sdk\/client-[a-z]+/g, '')), 'an email address in the template')
  assert.match(template, /AlertEmail:\n(?: {4}.*\n)*? {4}Type: String\n/)
  assert.ok(!/AlertEmail:\n(?: {4}.*\n)*? {4}Default:/.test(template), 'AlertEmail must have no default')
  for (const d of ['https://dazl.ai/api/health', 'https://dazl.ai/api/health/deep', 'https://api.dazl.ai/dazl/health/deep']) assert.ok(template.includes(`Default: ${d}\n`), d)
  assert.match(template, /FailuresBeforeAlert:\n(?: {4}.*\n)*? {4}Default: 3\n/)
  assert.match(template, /ReminderMinutes:\n(?: {4}.*\n)*? {4}Default: 60\n/)
  assert.match(template, /RetentionInDays: 30\n/)
  assert.match(template, /ScheduleExpression: rate\(1 minute\)\n/)
  // least privilege: no wildcard action, no managed policy, no "*" resource
  assert.ok(!/Action: ['"]?\*|Resource: ['"]?\*['"]?\n|ManagedPolicyArns|:\*['"]?\n {14,}- |Action:.*:\*/.test(template), 'a wildcard in the role')
})
