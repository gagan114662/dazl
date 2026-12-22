// Intent (task goal): "one shared health verdict (HTTP 200, ok true, expected commit and instance) used by every probe that reads /api/health".
// ops/health-smoke.mjs is that verdict. It is run for real against a local server answering what production answered in the failures
// the verdict exists for: a 200 that says ok false (#2305), another release, another instance, and not-JSON.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { verdict } from '../../ops/health-smoke.mjs'

const SMOKE = new URL('../../ops/health-smoke.mjs', import.meta.url).pathname
const COMMIT = 'a'.repeat(40)
let status = 200, body = { ok: true, commit: COMMIT, instance: 'i-1' }, raw = null
let redirect = false
const server = http.createServer((req, res) => {
  if (redirect && req.url === '/api/health') { res.writeHead(302, { location: '/elsewhere' }); return res.end() }
  res.writeHead(status, { 'content-type': 'application/json' }); res.end(raw ?? JSON.stringify(body))
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`
test.after(() => server.close())
const answer = (s, b, r = null) => { status = s; body = b; raw = r }
// async, never spawnSync: the server lives in this process, and a blocked loop would turn every answer into a timeout
const probeAt = (script, ...args) => new Promise(done => {
  const p = spawn(process.execPath, [script, base, ...args]); let err = ''
  p.stderr.on('data', d => { err += d }); p.on('close', code => done({ code, err }))
})
const probe = (...args) => probeAt(SMOKE, ...args)

test('healthy: 200, ok true, the commit asked for', async () => {
  answer(200, { ok: true, commit: COMMIT, instance: 'i-1' })
  assert.equal((await probe(COMMIT)).code, 0)
  assert.equal((await probe(COMMIT, '5000', '--instance', 'i-1')).code, 0)
})
test('refused: 200 with ok false', async () => {
  answer(200, { ok: false, commit: COMMIT, checks: { db: { ok: false } } })
  const r = await probe(COMMIT)
  assert.equal(r.code, 1); assert.match(r.err, /not ok \(db not answering\)/)
})
test('refused: 503 even when it says ok true', async () => {
  answer(503, { ok: true, commit: COMMIT })
  assert.equal((await probe(COMMIT)).code, 1)
})
test('refused: another release or another instance', async () => {
  answer(200, { ok: true, commit: 'b'.repeat(40), instance: 'i-1' })
  const other = await probe(COMMIT)
  assert.equal(other.code, 1); assert.match(other.err, /expected a{40}/)
  answer(200, { ok: true, commit: COMMIT, instance: 'i-2' })
  assert.equal((await probe(COMMIT, '5000', '--instance', 'i-1')).code, 1)
})
test('refused: an answer that is not JSON, and a server that is not there', async () => {
  answer(200, null, '<html>bad gateway</html>')
  assert.equal((await probe(COMMIT)).code, 1)
  const gone = spawnSync(process.execPath, [SMOKE, 'http://127.0.0.1:9', COMMIT, '1000'], { encoding: 'utf8' })
  assert.equal(gone.status, 1); assert.match(gone.stderr, /not reachable/)
})
test('run through a symlinked folder it still judges (a skipped main would exit 0 and pass everything)', async () => {
  const link = join(mkdtempSync(join(tmpdir(), 'hs-')), 'ops'); symlinkSync(new URL('../../ops', import.meta.url).pathname, link)
  answer(503, { ok: false, commit: COMMIT })
  const r = await probeAt(join(link, 'health-smoke.mjs'), COMMIT)
  assert.equal(r.code, 1); assert.match(r.err, /HTTP 503, not ok/)
})
test('--judge reads a curl answer for the deploy script: identity reports an unhealthy build, ready does not', () => {
  const judge = (mode, text) => spawnSync(process.execPath, [SMOKE, '--judge', mode], { input: text, encoding: 'utf8' }).stdout.trim()
  const sick = `${JSON.stringify({ ok: false, commit: COMMIT, instance: 'i-1' })}\n200\n`
  assert.equal(judge('identity', sick), `${COMMIT} i-1`)
  assert.equal(judge('ready', sick), '- -')
  assert.equal(judge('ready', `${JSON.stringify({ ok: true, commit: COMMIT, instance: 'i-1' })}\n200\n`), `${COMMIT} i-1`)
  assert.equal(judge('ready', `${JSON.stringify({ ok: true, commit: COMMIT, instance: 'i-1' })}\n503\n`), '- -')
  assert.equal(judge('ready', 'not json\n200\n'), '- -')
})
test('verdict is null only for a healthy answer', () => {
  assert.equal(verdict(200, { ok: true, commit: COMMIT }, { commit: COMMIT }), null)
  assert.notEqual(verdict(200, { ok: 'true', commit: COMMIT }, { commit: COMMIT }), null)
})

test('refused: a redirect is never followed to a healthy answer', async () => {
  answer(200, { ok: true, commit: COMMIT }); redirect = true
  try {
    const r = await probe(COMMIT)
    assert.equal(r.code, 1); assert.match(r.err, /HTTP 302/)
  } finally { redirect = false }
})

// Intent (review, one health verdict): the readiness rule is one versioned list of answers; this copy of it, and the copy in each standalone probe, agree on every one.
import { readFileSync } from 'node:fs'
import { JUDGE_VERSION } from '../../ops/health-smoke.mjs'
const VECTORS = JSON.parse(readFileSync(new URL('../../ops/health-judge-vectors.json', import.meta.url), 'utf8'))
test('the readiness judge answers every shared vector, by function and by --judge ready', () => {
  assert.equal(JUDGE_VERSION, VECTORS.version)
  for (const v of VECTORS.vectors) {
    assert.equal(verdict(v.status, v.body) === null, v.ready, v.name)
    const input = `${typeof v.body === 'string' ? v.body : JSON.stringify(v.body)}\n${v.status}`
    const out = spawnSync(process.execPath, [SMOKE, '--judge', 'ready'], { input }).stdout.toString().trim()
    assert.equal(out !== '- -', v.ready, `${v.name}: ${out}`)
  }
})
