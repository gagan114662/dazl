import { test } from 'node:test'
import assert from 'node:assert/strict'
import { acknowledged, HttpError, postJson, readError, requestJson, UnexpectedResponse, writeError } from '../app/app/request-state.ts'

test('#902 a malformed or lost successful receipt never replays a write', async t => {
  let response: () => Response
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    assert.equal(options.method, 'POST')
    attempts++
    return response()
  })
  const save = () => postJson('/fixture', { keyword: 'existing' }, acknowledged)
  for (const body of [null, [], { ok: 'true' }, { ok: false }, { ok: true, error: 'conflicting' }, { unexpected: true }, 'truncated']) {
    response = () => body === 'truncated' ? new Response('{') : Response.json(body)
    const before = attempts
    await assert.rejects(save(), UnexpectedResponse)
    assert.equal(attempts, before + 1)
  }
  response = () => { throw new TypeError('unreachable') }
  await assert.rejects(save(), TypeError)
  assert.equal(attempts, 8)
  response = () => Response.json({ ok: true })
  assert.deepEqual(await save(), { ok: true })
  assert.equal(attempts, 9)
})

test('#902 a refusal is distinct from a network failure or a malformed success', async t => {
  let status = 401
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: { unexpected: true } }, { status }))
  for (const [code, pattern] of [[401, /sign in/i], [403, /workspace access/i], [500, /error 500/i]] as const) {
    status = code
    await assert.rejects(requestJson('/fixture', acknowledged), error => {
      assert.ok(error instanceof HttpError)
      assert.match(readError('your inbox', error), pattern)
      assert.doesNotMatch(writeError(error), /object Object/)
      return true
    })
  }
  assert.match(readError('your inbox', new TypeError()), /connection/i)
  assert.match(readError('your inbox', new UnexpectedResponse()), /unexpected response/i)
})
