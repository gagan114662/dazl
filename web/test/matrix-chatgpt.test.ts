import { spawnSync } from 'node:child_process'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chatgptRoute, chatgptReady, subscriptionOnly } from '../scripts/matrix-chatgpt.mts'

const env = { HERMES_GATEWAY_URL: 'http://127.0.0.1:8900', HERMES_SEARCH_URL: 'http://localhost:18902', DAZL_HERMES_GATEWAY_TOKEN: 'fixture' }
const route = chatgptRoute(env)!
const contract = { model: 'claude-sonnet-4-6', codex_test: true, completion_contract: 'single-anthropic-v1', structured_outputs: true, tool_calls: false,
  retries: 0, max_tokens: 4096, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1' }

test('ChatGPT matrix refuses missing configuration, unsafe links and absent Codex without posting a prompt', async () => {
  assert.equal(chatgptRoute({}), null)
  assert.equal(chatgptRoute({ ...env, HERMES_GATEWAY_URL: 'http://gateway.example' }), null)
  assert.equal(chatgptRoute({ ...env, HERMES_GATEWAY_URL: 'https://user:password@example.org' }), null)
  const calls: string[] = []
  assert.equal(await chatgptReady(route, async (url, init) => {
    calls.push(String(url))
    assert.equal(init?.redirect, 'error')
    return Response.json({ ...contract, codex_test: false, subscription_auth: true })
  }), false)
  assert.deepEqual(calls, ['http://127.0.0.1:8900/health'])
  assert.equal(await chatgptReady(route, async () => { throw new Error('offline') }), false)
  assert.equal(await chatgptReady(route, async url => {
    if (String(url).endsWith('/health')) return Response.json(contract)
    return new Response(null, { status: 503 })
  }), false)
  assert.equal(await chatgptReady(route, async () => Response.json(contract)), false)
})

test('private readiness checks the POST-only service without sending a query or gateway credentials', async () => {
  for (const [status, error, ready] of [[400, 'invalid_queries', true], [404, 'invalid_queries', false],
    [400, 'invalid_locale', false], [200, 'invalid_queries', false]] as const) {
    const calls: Request[] = []
    const result = await chatgptReady(route, async (url, init) => {
      const req = new Request(url, init)
      calls.push(req)
      if (req.url.endsWith('/health')) return Response.json(contract)
      return Response.json({ error }, { status })
    })
    assert.equal(result, ready)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].url, 'http://localhost:18902/search')
    assert.equal(calls[1].method, 'POST')
    assert.equal(calls[1].headers.has('authorization'), false)
    assert.equal(calls[1].redirect, 'error')
    assert.deepEqual(await calls[1].json(), { queries: [] })
  }
})

test('ChatGPT matrix sends only explicit Codex completions and refuses a different served model', async () => {
  let mismatch = false
  let sent = 0
  let model = 'chatgpt-codex'
  const send = subscriptionOnly(route, async (req, init) => {
    assert.equal(init?.redirect, 'error')
    assert.equal((await (req as Request).json()).transport, 'codex')
    sent++
    return Response.json({ model })
  }, () => { mismatch = true })
  const post = { method: 'POST', body: JSON.stringify({ transport: 'codex' }) }
  await assert.rejects(send('https://api.anthropic.com/v1/messages', post), /direct_model_disabled/)
  await assert.rejects(send(route.gateway, { method: 'POST', body: '{}' }), /subscription_required/)
  assert.equal(sent, 0)
  assert.equal((await send(route.gateway, post)).ok, true)
  model = 'other'
  await assert.rejects(send(route.gateway, post), /unexpected_model/)
  assert.equal(mismatch, true)
  await assert.rejects(send(route.gateway, post), /unexpected_model/)
  assert.equal(sent, 2)
})

test('private matrix dry run needs no provider keys and refuses paid contacts', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', 'scripts/matrix-local.mts', '--matrix', 'test/fixtures/matrix-1099.json',
    '--chatgpt', '--dry', ...args,
  ], { cwd: new URL('../', import.meta.url), env: { NODE_ENV: 'test', PATH: process.env.PATH, ...env, DAZL_HERMES_GATEWAY_TOKEN: 'secret-for-matrix' }, encoding: 'utf8', timeout: 15000 })
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /ChatGPT QA configured/)
  assert.doesNotMatch(result.stdout, /Anthropic key|TINYFISH_API_KEY|secret-for-matrix/)
  assert.equal(run('--contacts').status, 2)
})
