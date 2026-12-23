import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publicQaPage, personalTransport, settings, parseTurn, cliFailure, loginFailure, chatGptStatus, signedIn, cliTurn } from '../scripts/codex-local.mts'
import { chatgptReady, chatgptRoute, subscriptionOnly } from '../scripts/matrix-chatgpt.mts'
import { atsDate, atsList, atsPosting } from '../lib/discover/ats-dates.ts'
import { fetchPublicHtml } from '../lib/net/public-fetch.ts'

test('login startup failures are separate from missing authentication and never expose CLI output', () => {
  assert.match(loginFailure({ killed: true, stderr: 'private' }), /timed out/)
  assert.match(loginFailure({ code: 'ENOENT' }), /not found/)
  assert.doesNotMatch(loginFailure(new Error('private')), /private/)
})

test('personal CLI pins ChatGPT login and disables tools for completions', () => {
  for (const search of [false, true]) {
    const args = settings(search)
    assert.equal(args.includes('--model'), false)
    assert.deepEqual(settings(search, true).slice(0, 3), ['exec', '--model', 'gpt-6-luna'])
    assert.deepEqual(settings(search, true).slice(3), args.slice(1))
    for (const flag of ['--ignore-user-config', '--ephemeral', 'read-only', 'forced_login_method="chatgpt"', 'model_provider="openai"']) assert.ok(args.includes(flag))
    for (const feature of ['apps', 'plugins', 'remote_plugin', 'in_app_browser', 'multi_agent', 'shell_tool', 'unified_exec']) {
      assert.equal(args[args.indexOf(feature) - 1], '--disable')
    }
    assert.ok(args.includes('mcp_servers={}'))
    assert.ok(args.includes(search ? 'web_search="live"' : 'web_search="disabled"'))
  }
})

test('search requires a real search event and a completed turn', () => {
  const item = (type: string) => JSON.stringify({ type: 'item.completed', item: { type, text: '[]' } })
  const done = JSON.stringify({ type: 'turn.completed' })
  const message = item('agent_message') + '\n' + done
  assert.equal(parseTurn(message, false), '[]')
  assert.throws(() => parseTurn(message, true), /codex_no_search/)
  assert.equal(cliFailure({stdout:'{"type":"error","message":"Usage limit reached"}'}), 'codex_limit')
  assert.equal(cliFailure(new Error('codex_no_search')), 'codex_no_search')
  assert.throws(() => parseTurn(item('agent_message'), false))
  assert.throws(() => parseTurn(item('command_execution') + '\n' + message, false))
  assert.throws(() => parseTurn(item('web_search') + '\n' + message, false))
  assert.throws(() => parseTurn(item('mcp_tool_call') + '\n' + message, true))
  assert.equal(parseTurn(item('web_search') + '\n' + message, true), '[]')
})

test('an unserved GET on the search adapter is a 404, not an auth stop', async () => {
  // The benchmark's company lookup fetches /companies/categories here. Before this rule the request fell through to the
  // gateway auth check and ended the case as wrong_route.
  const local = personalTransport(async () => '{}')
  const route = chatgptRoute(local.env)!
  assert.equal((await local.send(new URL('/companies/categories', route.search))).status, 404)
})

test('private search and model round trip use only the selected transport', async () => {
  const calls: string[] = []
  const local = personalTransport(async kind => {
    calls.push(kind)
    return kind === 'web_search' ? '[[{"title":"Example","url":"https://example.org/","snippet":"Public page"}]]' : '{"venues":[]}'
  })
  const route = chatgptRoute(local.env)!
  assert.equal(await chatgptReady(route, local.send), true)
  assert.deepEqual(calls, [])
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


test('classify a refused CLI startup without publishing prompt or raw stderr', () => {
  const error = { stderr: 'private input\nError: failed to initialize in-process app-server client: Operation not permitted (os error 1)' }
  assert.equal(cliFailure(error), 'codex_startup_denied')
  assert.equal(cliFailure({ stderr: 'private input' }), 'codex_turn_failed')
  assert.equal(cliFailure({ killed: true, stderr: '' }), 'codex_timeout')
})

test('a case timeout cancels pending CLI calls and blocks any later dispatch', async () => {
  const started = Promise.withResolvers<void>()
  let count = 0
  const local = personalTransport(async (_kind, _prompt, signal) => {
    count++
    started.resolve()
    return new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    })
  })
  const route = chatgptRoute(local.env)!
  const request = () => local.send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
    body: JSON.stringify({ transport: 'codex', prompt: 'plan', max_tokens: 4096 }) })
  const pending = request()
  await started.promise
  local.cancel()
  await assert.rejects(pending, /codex_stopped/)
  await assert.rejects(request(), /codex_stopped/)
  assert.equal(local.reason(), 'codex_cancelled')
  assert.equal(count, 1)
})

test('CLI startup failure survives a later search probe and stays private', async () => {
  const local = personalTransport(async () => { throw new Error('codex_startup_denied') })
  const route = chatgptRoute(local.env)!
  const request = () => local.send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
    body: JSON.stringify({ transport: 'codex', prompt: 'plan', max_tokens: 4096 }) })
  await assert.rejects(request(), /codex_stopped/)
  assert.equal((await local.send(new URL('/search', route.search), { method: 'POST' })).status, 400)
  assert.equal(local.reason(), 'codex_startup_denied')
})

test('#2249 subscription search has one bounded attempt and no provider fallback', async () => {
  const local = personalTransport(async () => { throw new Error('codex_timeout') })
  assert.equal(local.env.HERMES_SEARCH_SINGLE_ATTEMPT, '1')
  const url = new URL('/search', chatgptRoute(local.env)!.search)
  await local.send(url, { method: 'POST', body: JSON.stringify({ queries: ['query'] }) })
  assert.equal(local.reason(), 'codex_timeout')
  assert.equal(cliFailure({ stderr: 'private input. You have hit your usage limit.' }), 'codex_limit')
})

test('#2249 normal cancellation of leftover searches does not destroy completed results', async () => {
  const controller = new AbortController()
  const local = personalTransport(async () => { controller.abort(); throw new Error('cancelled') })
  const url = new URL('/search', chatgptRoute(local.env)!.search)
  await assert.rejects(local.send(url, { method: 'POST', signal: controller.signal, body: JSON.stringify({ queries: ['query'] }) }), { name: 'AbortError' })
  assert.equal(local.stopped(), false)
})

test('private QA can read plain board text only through the existing public reader', async () => {
  const request = (url: string) => new Request(url, { headers: { accept: 'text/plain', authorization: 'secret' } })
  const reader = 'https://r.jina.ai/'
  const answer = await publicQaPage(request(reader + 'https://example.org/open'), async (url, options) => {
    assert.equal(options?.acceptHeader, 'text/plain')
    assert.equal(options?.accept?.test('text/plain; charset=utf-8'), true)
    assert.equal(options?.accept?.test('text/plaintext'), false)
    assert.equal(options?.accept?.test('application/json'), false)
    assert.equal(options?.headers, undefined)
    assert.equal(options?.followRedirects, false)
    return { html: 'Public posting', finalUrl: url, status: 200 }
  })
  assert.equal(answer.headers.get('content-type'), 'text/plain')
  assert.equal(await answer.text(), 'Public posting')
  for (const path of ['http://localhost/test', 'https://name:secret@example.org/', 'http://127.0.0.1/']) {
    assert.equal((await publicQaPage(request(reader + path), async () => assert.fail('unsafe read'))).status, 400)
  }
  await publicQaPage(request('https://r.jina.ai.example.org/https://example.org'), async (_url, options) => {
    assert.deepEqual(options, { followRedirects: false })
    return { error: 'blocked' }
  })
  await publicQaPage(request('https://example.org/'), async (url, options) => {
    assert.deepEqual(options, { followRedirects: false })
    return { html: '<p>Page</p>', finalUrl: url, status: 200 }
  })
})

test('private QA reads the date APIs used for job listings and individual postings', async () => {
  const id = '1734499c-2282-4616-bc70-7c7b15ce7159'
  const postings = [
    'https://boards.greenhouse.io/widgets/jobs/123',
    `https://jobs.lever.co/widgets/${id}`,
    `https://jobs.eu.lever.co/widgets/${id}`,
    `https://jobs.ashbyhq.com/widgets/${id}`,
    'https://apply.workable.com/widgets/j/1A2B3C4D5E',
    'https://jobs.smartrecruiters.com/Widgets/123456789-engineer',
  ]
  const boards = ['boards.greenhouse.io', 'jobs.lever.co', 'jobs.eu.lever.co', 'jobs.ashbyhq.com', 'apply.workable.com']
  const urls = [...postings.map(url => atsPosting(url)!.apiUrl), ...boards.map(host => atsList(`https://${host}/widgets`)!.apiUrl)]
  for (const url of urls) {
    const answer = await publicQaPage(new Request(url, { headers: { accept: 'application/json', cookie: 'private', authorization: 'secret' } }),
      async (target, options) => {
        assert.equal(target, url)
        assert.equal(options?.acceptHeader, 'application/json')
        assert.equal(options?.accept?.test('application/json; charset=utf-8'), true)
        assert.equal(options?.accept?.test('application/jsonp'), false)
        assert.equal(options?.accept?.test('text/html'), false)
        assert.equal(options?.headers, undefined)
        assert.equal(options?.followRedirects, false)
        assert.equal(options?.maxBytes, 12_000_000)
        return { html: '{"ok":true}', finalUrl: target, status: 200 }
      })
    assert.equal(answer.headers.get('content-type'), 'application/json')
    assert.deepEqual(await answer.json(), { ok: true })
  }
})

test('date verification accepts only a JSON response on the first permitted hop', async () => {
  const posting = 'https://boards.greenhouse.io/widgets/jobs/123'
  const json = '{"first_published":"2026-12-01"}'
  const now = new Date('2026-12-02T00:00:00Z')
  for (const [status, contentType, body, expected] of [
    [200, 'application/json', json, '2026-12-01'],
    [302, 'application/json', json, null],
    [200, 'text/html', json, null],
    [200, 'application/json', '<html>not a job record</html>', null],
  ] as const) {
    const hits: string[] = []
    const send: typeof fetch = async (input, init) => publicQaPage(new Request(input, init), (url, options) =>
      fetchPublicHtml(url, { ...options, lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async target => {
          hits.push(String(target))
          return new Response(body, { status, headers: { 'Content-Type': contentType, Location: '/v1/boards/widgets/jobs/456' } })
        },
      }))
    assert.equal((await atsDate(posting, send, now))?.date ?? null, expected)
    assert.deepEqual(hits, ['https://boards-api.greenhouse.io/v1/boards/widgets/jobs/123'])
  }
})

test('private QA denies JSON requests outside the fixed public date endpoints before dispatch', async () => {
  const api = 'https://boards-api.greenhouse.io/v1/boards/widgets/jobs/123'
  for (const url of [
    api.replace('https:', 'http:'), api.replace('.io/', '.io:444/'), api.replace('.io/', '.io.example.org/'),
    api + '/extra', api + '?key=secret', api + '#other', api.replace('widgets', 'a%2Fb'),
    'https://api.lever.co/v0/postings/widgets/invalid', 'https://api.lever.co/v0/postings/widgets?mode=json&x=1',
    'https://api.ashbyhq.com/posting-api/job-board/widgets/private', 'https://apply.workable.com/api/v1/accounts/widgets',
    'https://api.smartrecruiters.com/v1/companies/widgets/postings/abc', 'https://example.org/open',
  ]) {
    const req = new Request(url, { headers: { accept: 'application/json' } })
    assert.equal((await publicQaPage(req, async () => assert.fail('disallowed JSON request'))).status, 400)
  }
  const post = new Request(api, { method: 'POST', headers: { accept: 'application/json' } })
  assert.equal((await publicQaPage(post, async () => assert.fail('must be GET'))).status, 400)
})

test('the shared CLI cap counts search batches and model turns and stops before dispatch', async () => {
  let calls = 0
  const local = personalTransport(async kind => { calls++; return kind === 'web_search' ? '[[],[]]' : '{}' })
  const route = chatgptRoute(local.env)!
  const complete = () => local.send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
    body: JSON.stringify({ transport: 'codex', prompt: 'analysis', max_tokens: 32 }) })
  const search = () => local.send(new URL('/search', route.search), { method: 'POST', body: JSON.stringify({ queries: ['a', 'b'] }) })
  const before = local.usage()
  assert.equal((await search()).status, 200)
  for (let i = 0; i < 99; i++) assert.equal((await complete()).status, 200)
  assert.deepEqual(before, { model_turns: 0, search_turns: 0 })
  assert.equal((await search()).status, 400)
  await assert.rejects(complete(), /codex_stopped/)
  assert.equal(local.reason(), 'codex_turn_cap')
  assert.deepEqual(local.usage(), { model_turns: 99, search_turns: 1 })
  assert.equal(calls, 100)
})

// A run of the 16 core prompts stopped at its first one (2026-12-22): the 100 turns were one allowance for the whole run, so a
// later prompt had only what the earlier ones left. Each prompt now starts with the full 100.
test('each benchmark case starts with its own 100 turns, whatever the cases before it used', async () => {
  let calls = 0
  const local = personalTransport(async kind => { calls++; return kind === 'web_search' ? '[[]]' : '{}' })
  const route = chatgptRoute(local.env)!
  const complete = () => local.send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
    body: JSON.stringify({ transport: 'codex', prompt: 'analysis', max_tokens: 32 }) })
  const search = () => local.send(new URL('/search', route.search), { method: 'POST', body: JSON.stringify({ queries: ['a'] }) })
  // the first case finishes after 18 search turns and 50 model turns
  local.startCase()
  for (let i = 0; i < 18; i++) assert.equal((await search()).status, 200)
  for (let i = 0; i < 50; i++) assert.equal((await complete()).status, 200)
  local.startCase()
  for (let i = 0; i < 40; i++) assert.equal((await search()).status, 200)
  for (let i = 0; i < 60; i++) assert.equal((await complete()).status, 200, `the second case's model turn ${i + 1}`)
  assert.equal(local.stopped(), false)
  await assert.rejects(complete(), /codex_stopped/, 'its 101st turn is refused')
  assert.equal(local.reason(), 'codex_turn_cap')
  assert.deepEqual(local.usage(), { model_turns: 110, search_turns: 58 })
  assert.equal(calls, 168)
})

// #2249 (2026-12-19): a real Toronto run was discarded at 178 s after 45 good turns because one CLI turn exited with an unclassified failure.
test('#2249 one unclassified turn failure is tried once more and counted; a second one, or any classified failure, still stops the case', async () => {
  const post = (local: ReturnType<typeof personalTransport>) => {
    const route = chatgptRoute(local.env)!
    return local.send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
      body: JSON.stringify({ transport: 'codex', response_kind: 'buyer_venues', prompt: 'List venues', max_tokens: 4096 }) })
  }
  let calls = 0
  const flaky = personalTransport(async () => { if (++calls === 1) throw new Error('codex_turn_failed'); return '{"venues":[]}' })
  assert.equal((await (await post(flaky)).json()).model, 'chatgpt-codex')
  assert.equal(flaky.stopped(), false)
  assert.deepEqual(flaky.usage(), { search_turns: 0, model_turns: 2 }, 'the second try is a real turn against the cap')
  assert.equal(flaky.retried(), 1)

  calls = 0
  const broken = personalTransport(async () => { calls++; throw new Error('codex_turn_failed') })
  await assert.rejects(post(broken), /codex_stopped/)
  assert.equal(calls, 2, 'exactly one more try')
  assert.equal(broken.reason(), 'codex_turn_failed')

  for (const code of ['codex_limit', 'codex_timeout', 'codex_startup_denied', 'codex_output_invalid', 'codex_incomplete']) {
    calls = 0
    const local = personalTransport(async () => { calls++; throw new Error(code) })
    await assert.rejects(post(local), /codex_stopped/)
    assert.equal(calls, 1, `${code} is never retried`)
    assert.equal(local.reason(), code)
  }
})

test('#2249 a denied PATH alias on macOS does not hide an unambiguous ChatGPT login', () => {
  const warning = 'WARNING: proceeding, even though we could not create PATH aliases: Operation not permitted (os error 1)'
  const ok = 'Logged in using ChatGPT'
  assert.equal(chatGptStatus('', warning + '\r\n' + ok + '\r\n'), true)
  assert.equal(chatGptStatus(ok, warning), true)
  assert.equal(chatGptStatus('', ok), true)
  assert.equal(chatGptStatus(ok, ''), true)
  for (const bad of ['', 'Not logged in', 'Logged in using an API key', 'Unknown warning\n' + ok, ok + '\nLogged in using an API key', ok + '\n' + ok]) {
    assert.equal(chatGptStatus('', warning + '\n' + bad), false)
  }
  assert.equal(chatGptStatus(ok, 'Unknown warning'), false)
  assert.equal(chatGptStatus(warning + '\n' + ok, ''), false)
})

// A machine can keep the ChatGPT login under a separate user, reached as `sudo -n -H -u <user> codex` (bench/README.md).
// The bench was refused there because it started plain `codex` as the person running it, who was not signed in.
test('DAZL_CODEX_COMMAND starts the signed-in Codex for the login check and each turn, and that user can read the schema', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-codex-command-'))
  const standIn = join(dir, 'codex-as-its-user.mjs')
  const record = join(dir, 'record.json')
  // Takes the place of `sudo ... codex`: it prints the real CLI's reading for a ChatGPT login and, during a turn, records
  // the arguments and the permission bits another user would meet in the folder Codex starts in.
  writeFileSync(standIn, `
import { readFileSync, statSync, writeFileSync } from 'node:fs'
const [record, ...args] = process.argv.slice(2)
if (args.join(' ') === 'login status') { process.stdout.write('Logged in using ChatGPT\\n'); process.exit(0) }
const schema = args[args.indexOf('--output-schema') + 1]
readFileSync(0)
writeFileSync(record, JSON.stringify({ args, folder: statSync('.').mode & 0o777, schema: statSync(schema).mode & 0o777 }))
process.stdout.write(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '{"venues":[]}' } }) + '\\n' + JSON.stringify({ type: 'turn.completed' }) + '\\n')
`)
  const before = process.env.DAZL_CODEX_COMMAND
  process.env.DAZL_CODEX_COMMAND = `${process.execPath} ${standIn} ${record}`
  try {
    assert.equal(await signedIn(), true)
    assert.equal(await cliTurn()('buyer_venues', 'List venues', AbortSignal.timeout(20000)), '{"venues":[]}')
    const seen = JSON.parse(readFileSync(record, 'utf8'))
    assert.deepEqual(seen.args.slice(0, 1), ['exec'])
    assert.equal(seen.folder, 0o755)
    assert.equal(seen.schema, 0o644)
  } finally {
    if (before === undefined) delete process.env.DAZL_CODEX_COMMAND
    else process.env.DAZL_CODEX_COMMAND = before
    rmSync(dir, { recursive: true, force: true })
  }
})
