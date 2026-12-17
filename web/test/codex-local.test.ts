import assert from 'node:assert/strict'
import test from 'node:test'
import { personalTransport, settings, parseTurn } from '../scripts/codex-local.mts'
import { chatgptReady, chatgptRoute, subscriptionOnly } from '../scripts/matrix-chatgpt.mts'

test('personal CLI pins ChatGPT login and disables tools for completions', () => {
  for (const search of [false, true]) {
    const args = settings(search)
    for (const flag of ['--ignore-user-config', '--ephemeral', 'read-only', 'forced_login_method="chatgpt"', 'model_provider="openai"']) assert.ok(args.includes(flag))
    assert.ok(args.includes(search ? 'web_search="live"' : 'web_search="disabled"'))
  }
})

test('search requires a real search event and a completed turn', () => {
  const item = (type: string) => JSON.stringify({ type: 'item.completed', item: { type, text: '[]' } })
  const done = JSON.stringify({ type: 'turn.completed' })
  const message = item('agent_message') + '\n' + done
  assert.equal(parseTurn(message, false), '[]')
  assert.throws(() => parseTurn(message, true))
  assert.throws(() => parseTurn(item('agent_message'), false))
  assert.throws(() => parseTurn(item('command_execution') + '\n' + message, false))
  assert.throws(() => parseTurn(item('web_search') + '\n' + message, false))
  assert.equal(parseTurn(item('web_search') + '\n' + message, true), '[]')
})

test('private search and model round trip use only the selected transport', async () => {
  const calls: string[] = []
  const local = personalTransport(async kind => {
    calls.push(kind)
    return kind === 'web_search' ? '[[{"title":"Example","url":"https://example.org/","snippet":"Public page"}]]' : '{"venues":[]}'
  })
  const route = chatgptRoute(local.env)!
  assert.equal(await chatgptReady(route, local.send), true)
  const send = subscriptionOnly(route, local.send, () => assert.fail('wrong model'))
  const res = await send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
    body: JSON.stringify({ transport: 'codex', response_kind: 'buyer_venues', prompt: 'List venues', max_tokens: 4096 }) })
  assert.equal((await res.json()).model, 'chatgpt-codex')
  const search = await send(new URL('/search', route.search), { method: 'POST', body: JSON.stringify({ queries: ['query'] }) })
  assert.equal((await search.json()).query[0].url, 'https://example.org/')
  assert.deepEqual(calls, ['buyer_venues', 'web_search'])
})

test('a failed turn halts pending and later requests without a provider retry', async () => {
  let calls = 0
  const local = personalTransport(async () => { calls++; throw new Error('limit') })
  const route = chatgptRoute(local.env)!
  const request = () => local.send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
    body: JSON.stringify({ transport: 'codex', prompt: 'plan', max_tokens: 4096 }) })
  await assert.rejects(request(), /codex_stopped/)
  await assert.rejects(request(), /codex_stopped/)
  assert.equal((await local.send(new URL('/search', route.search), { method: 'POST' })).status, 400)
  assert.equal(calls, 1)
  assert.equal(local.stopped(), true)
})

test('unmarked model requests and requests to external providers never dispatch', async () => {
  for (const direct of [true, false]) {
    let calls = 0
    const local = personalTransport(async () => { calls++; return '{}' })
    const route = chatgptRoute(local.env)!
    await assert.rejects(local.send(direct ? 'https://provider.invalid/' : route.gateway, {
      method: 'POST', headers: { Authorization: 'Bearer ' + route.token }, body: '{"prompt":"plan","max_tokens":20}' }))
    assert.equal(calls, 0)
  }
})
