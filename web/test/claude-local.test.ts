// #2249: the benchmark on the owner's Claude subscription, through `claude -p`. A stub stands in for the CLI: nothing here reaches a
// model, the network or a login. The stub's events copy the shape Claude Code 2.1.353 printed on 2026-12-20.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { CLAUDE_MODEL, claudeTurn, claudeSettings, parseClaudeTurn, subscriptionLogin } from '../scripts/claude-local.mts'
import { personalTransport } from '../scripts/codex-local.mts'
import { chatgptRoute } from '../scripts/matrix-chatgpt.mts'

const LOGIN = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' }
const url = 'https://example.org/opening'
type Event = Record<string, unknown>
const init = (tools: string[], over: Event = {}): Event => ({ type: 'system', subtype: 'init', model: CLAUDE_MODEL, tools, mcp_servers: [], apiKeySource: 'none', claude_code_version: '2.1.353', ...over })
const called = (name: string): Event => ({ type: 'assistant', message: { model: CLAUDE_MODEL, content: [{ type: 'tool_use', id: `id-${name}`, name, input: {} }] } })
const found = (content: unknown, over: Event = {}): Event => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'id-WebSearch', content, ...over }] } })
const limit = (over: Event = {}): Event => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', isUsingOverage: false, ...over } })
const result = (over: Event = {}): Event => ({ type: 'result', subtype: 'success', is_error: false, result: 'answer', total_cost_usd: 0.05, modelUsage: { [CLAUDE_MODEL]: {} }, permission_denials: [], ...over })
const groups = { groups: [[{ title: 'Opening', url, snippet: 'A clinic opened' }, { title: 'Made up', url: 'https://invented.example/', snippet: 'x' }]] }
const searchEvents = [init(['StructuredOutput', 'WebSearch']), called('WebSearch'), limit(), found(`Links: [{"title":"Opening","url":"${url}"}]`), called('StructuredOutput'),
  result({ structured_output: groups, modelUsage: { [CLAUDE_MODEL]: {}, 'claude-haiku-5-5': { webSearchRequests: 1 } } })]
const lines = (events: Event[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n'

// A `claude` that records what it was given and prints the canned answer.
// With keychain set it answers like Claude Code 2.1.353 on macOS, which finds its claude.ai login in the keychain under USER and
// reports signed out when USER is not the account the login was saved under.
function stub(t: TestContext, o: { login?: unknown; events?: Event[]; stderr?: string; code?: number; keychain?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-claude-stub-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const seen = join(dir, 'seen.jsonl'), bin = join(dir, 'claude')
  writeFileSync(join(dir, 'answer'), lines(o.events ?? [init([]), limit(), result()]))
  writeFileSync(join(dir, 'login'), JSON.stringify(o.login ?? LOGIN))
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2)
const stdin = args[0] === '-p' ? fs.readFileSync(0, 'utf8') : ''
fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, env: process.env, cwd: process.cwd(), files: fs.readdirSync('.'), stdin }) + '\\n')
if (args[0] === '--version') console.log('2.1.353 (Claude Code)')
else if (args[0] === 'auth') console.log(${o.keychain === undefined ? 'true' : `process.env.USER === ${JSON.stringify(o.keychain)}`}
  ? fs.readFileSync(${JSON.stringify(join(dir, 'login'))}, 'utf8') : JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' }))
else { process.stdout.write(fs.readFileSync(${JSON.stringify(join(dir, 'answer'))}, 'utf8')); process.stderr.write(${JSON.stringify(o.stderr ?? '')}); process.exitCode = ${o.code ?? 0} }
`)
  chmodSync(bin, 0o755)
  return { bin, dir, calls: () => existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [] }
}
const FORBIDDEN = { ANTHROPIC_API_KEY: 'sk-secret', ANTHROPIC_AUTH_TOKEN: 'secret', ANTHROPIC_BASE_URL: 'https://proxy.invalid', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_OAUTH_TOKEN: 'secret', CLAUDE_CONFIG_DIR: '/elsewhere', MATRIX_ANTHROPIC_KEY: 'secret' }
function withForbidden(t: TestContext) {
  const before = { ...process.env }
  Object.assign(process.env, FORBIDDEN)
  t.after(() => { for (const key of Object.keys(FORBIDDEN)) if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key] })
}

test('#2249 a set API key, endpoint or cloud switch never reaches the Claude CLI', async t => {
  withForbidden(t)
  const cli = stub(t)
  assert.equal((await subscriptionLogin(cli.bin)).version, '2.1.353')
  const turn = claudeTurn(cli.bin)
  assert.equal(await turn('text', 'private prompt', AbortSignal.timeout(20_000)), 'answer')
  assert.equal(cli.calls().length, 3)
  for (const call of cli.calls()) {
    assert.deepEqual(Object.keys(call.env).filter(k => /ANTHROPIC|CLAUDE|BEDROCK|VERTEX/i.test(k)), [])
    assert.doesNotMatch(JSON.stringify(call.env), /secret|proxy\.invalid/)
    assert.doesNotMatch(JSON.stringify(call.args), /private prompt/, 'a prompt is never in the process list')
  }
  const call = cli.calls().at(-1)
  assert.match(call.stdin, /private prompt/)
  assert.deepEqual(call.files, [], 'the working folder is empty: no CLAUDE.md, no project settings')
  assert.equal(existsSync(call.cwd), false, 'and is removed afterwards')
})

test('#2249 only a claude.ai subscription login is accepted', async t => {
  for (const login of [{ ...LOGIN, loggedIn: false }, { ...LOGIN, authMethod: 'api_key' }, { ...LOGIN, authMethod: 'console' }, { ...LOGIN, apiProvider: 'bedrock' }, { ...LOGIN, subscriptionType: null }, {}, 'nonsense'])
    await assert.rejects(subscriptionLogin(stub(t, { login }).bin), /claude\.ai subscription/)
  await assert.rejects(subscriptionLogin('/nonexistent/claude'), /not found/)
})

test('#2249 the child gets no file, shell or MCP tools and no saved settings; only a search turn gets web search', () => {
  for (const search of [false, true]) {
    const args = claudeSettings(search)
    const after = (name: string) => args[args.indexOf(name) + 1]
    assert.equal(args[0], '-p')
    assert.equal(after('--model'), CLAUDE_MODEL)
    assert.match(CLAUDE_MODEL, /^claude-[a-z]+-\d/, 'a full model name, never an alias that moves')
    assert.equal(after('--tools'), search ? 'WebSearch' : '')
    assert.equal(args.includes('--allowedTools'), search)
    assert.equal(after('--setting-sources'), '')
    assert.equal(after('--permission-mode'), 'dontAsk')
    for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--no-chrome']) assert.ok(args.includes(flag), flag)
    assert.equal(args.some(a => /dangerous|fallback|WebFetch|Bash|^--bare$|^--mcp-config$/i.test(a)), false)
  }
})

test('#2249 a turn that is not subscription-paid, not the fixed model or used another tool is refused', () => {
  const ok = [init([]), limit(), result()]
  assert.equal(parseClaudeTurn(lines(ok), false).answer, 'answer')
  const swap = (at: number, event: Event) => lines(ok.map((e, i) => i === at ? event : e))
  for (const [why, out, code] of [
    ['an API key was used', swap(0, init([], { apiKeySource: 'ANTHROPIC_API_KEY' })), /codex_startup_denied/],
    ['paid overage', swap(1, limit({ isUsingOverage: true })), /codex_limit/],
    ['limit reached', swap(1, limit({ status: 'rejected' })), /codex_limit/],
    ['another model', swap(0, init([], { model: 'claude-other-1' })), /codex_startup_denied/],
    ['a file tool was offered', swap(0, init(['Read'])), /codex_startup_denied/],
    ['an MCP server was loaded', swap(0, init([], { mcp_servers: [{ name: 'x' }] })), /codex_startup_denied/],
    ['the CLI updated itself mid-run', swap(0, init([], { claude_code_version: '2.1.999' })), /codex_startup_denied/],
    ['a tool was used', lines([ok[0], called('Bash'), ok[2]]), /codex_incomplete/],
    ['the turn failed', swap(2, result({ is_error: true })), /codex_incomplete/],
    ['rate limited', swap(2, result({ is_error: true, api_error_status: 429 })), /codex_limit/],
    ['another model did the work', swap(2, result({ modelUsage: { [CLAUDE_MODEL]: {}, 'claude-other-1': {} } })), /codex_incomplete/],
    ['cut short', lines(ok.slice(0, 2)), /codex_incomplete/],
    ['no start event', lines(ok.slice(1)), /codex_startup_denied/],
    ['not JSON', 'Not logged in', /codex_output_invalid/],
  ] as [string, string, RegExp][]) assert.throws(() => parseClaudeTurn(out, false, '2.1.353'), code, why)
})

test('#2249 a search turn needs a real search, and a link the search never returned is dropped', () => {
  const parsed = parseClaudeTurn(lines(searchEvents), true)
  assert.deepEqual(JSON.parse(parsed.answer), [[groups.groups[0][0]]])
  assert.deepEqual(parsed.models, [CLAUDE_MODEL, 'claude-haiku-5-5'])
  assert.throws(() => parseClaudeTurn(lines(searchEvents.filter(e => e !== searchEvents[1])), true), /codex_no_search/)
  // the same result as text blocks keeps its link (review of this change)
  const links = `Links: [{"title":"Opening","url":"${url}"}]`
  const swap = (event: Event) => lines(searchEvents.map((e, i) => i === 3 ? event : e))
  assert.deepEqual(JSON.parse(parseClaudeTurn(swap(found([{ type: 'text', text: links }])), true).answer), [[groups.groups[0][0]]])
  // a search that failed, gave no result, or whose links cannot be matched is a failed turn, never a good one that found nothing
  for (const bad of [found('Web search failed', { is_error: true }), limit(), found('[Opening](https://elsewhere.example/)')])
    assert.throws(() => parseClaudeTurn(swap(bad), true), /codex_turn_failed/)
  const none = searchEvents.map((e, i) => i === 3 ? found('No results') : i === 5 ? result({ structured_output: { groups: [[]] } }) : e)
  assert.equal(parseClaudeTurn(lines(none), true).answer, '[[]]')
})

test('#2249 a search and a model turn pass through the shared transport; dollars are an equivalent, apart from spend', async t => {
  const search = claudeTurn(stub(t, { events: searchEvents }).bin)
  const local = personalTransport(search)
  const found_ = await local.send(new URL('/search', chatgptRoute(local.env)!.search), { method: 'POST', body: JSON.stringify({ queries: ['clinics'] }) })
  assert.deepEqual(await found_.json(), { clinics: [groups.groups[0][0]] })
  assert.deepEqual(local.usage(), { search_turns: 1, model_turns: 0 })
  assert.deepEqual(search.report(), { models: ['claude-haiku-5-5', CLAUDE_MODEL], list_price_equivalent_usd: 0.05, unpriced_turns: 0 })

  const limited = personalTransport(claudeTurn(stub(t, { events: [init([]), limit({ status: 'rejected' }), result({ is_error: true })], code: 1 }).bin))
  const route = chatgptRoute(limited.env)!
  await assert.rejects(limited.send(route.gateway, { method: 'POST', headers: { Authorization: 'Bearer ' + route.token },
    body: JSON.stringify({ transport: 'codex', prompt: 'plan', max_tokens: 4096 }) }), /codex_stopped/)
  assert.equal(limited.reason(), 'codex_limit')
  assert.deepEqual(limited.usage(), { search_turns: 0, model_turns: 1 }, 'a usage limit is never retried')

  // words on a web page are not the CLI's own error
  const page = claudeTurn(stub(t, { events: [init(['StructuredOutput', 'WebSearch']), called('WebSearch'), found('Too many requests for dentists')], code: 1 }).bin)
  await assert.rejects(page('web_search', 'q', AbortSignal.timeout(20_000)), /codex_turn_failed/)
})

const bench = (cli: ReturnType<typeof stub>, ...args: string[]) => promisify(execFile)(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/matrix-local.mts', '--codex', '--matrix', '../bench/prompts.json', '--cases', 'toronto-dental-expanding', '--dry', '--claude', ...args],
  { cwd: join(import.meta.dirname, '..'), env: { NODE_ENV: 'test', PATH: process.env.PATH, HOME: cli.dir, USER: 'operator', ...FORBIDDEN, DAZL_BENCH_CLAUDE_CLI: cli.bin } })
  .then(r => ({ code: 0, out: r.stdout + r.stderr }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }))

test('#2249 Claude benchmark dry check accepts only a subscription and checks it with one reply', async t => {
  const cli = stub(t)
  const good = await bench(cli)
  assert.equal(good.code, 0, good.out)
  assert.match(good.out, new RegExp(`claude-cli ready: ${CLAUDE_MODEL}, Claude Code 2\\.1\\.353\\b`))
  assert.match(good.out, /claude-cli ready: .*login verified/)
  assert.deepEqual(cli.calls().map(c => c.args[0]), ['--version', 'auth', '-p'])
  const probe = cli.calls().at(-1)
  assert.equal(probe.args[probe.args.indexOf('--max-turns') + 1], '1')
  assert.equal(probe.args[probe.args.indexOf('--tools') + 1], '')
  assert.deepEqual(Object.keys(probe.env).filter(k => /ANTHROPIC|CLAUDE|BEDROCK|VERTEX/i.test(k)), [])
  const apiKey = stub(t, { login: { ...LOGIN, authMethod: 'api_key' } })
  const key = await bench(apiKey)
  assert.equal(key.code, 2)
  assert.match(key.out, /claude\.ai subscription/)
  assert.deepEqual(apiKey.calls().map(c => c.args[0]), ['--version', 'auth'])
  for (const other of ['--chatgpt', '--luna', '--contacts']) assert.equal((await bench(cli, other)).code, 2, other)
})

test('On a Mac the Claude dry check finds the keychain login: USER reaches the CLI, while keys and endpoints still do not', async t => {
  const cli = stub(t, { keychain: 'operator' })
  const checked = await bench(cli)
  assert.equal(checked.code, 0, checked.out)
  assert.match(checked.out, /claude-cli ready: .*login verified/)
  assert.deepEqual(cli.calls().map(c => c.args[0]), ['--version', 'auth', '-p'])
  for (const call of cli.calls()) {
    assert.equal(call.env.USER, 'operator')
    assert.deepEqual(Object.keys(call.env).filter(k => /ANTHROPIC|CLAUDE|BEDROCK|VERTEX/i.test(k)), [])
    assert.doesNotMatch(JSON.stringify(call.env), /secret|proxy\.invalid/)
  }
})

test('Claude Code dry check rejects the reported expired login despite cached subscription status', async t => {
  const expired = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run claude auth login to sign in again'
  for (const output of [{ events: [], stderr: expired, code: 1 }, { events: [result({ is_error: true, result: expired })] }]) {
    const cli = stub(t, { login: { ...LOGIN, subscriptionType: 'pro' }, ...output })
    const checked = await bench(cli)
    assert.equal(checked.code, 2, checked.out)
    assert.match(checked.out, /Claude Code login has expired\. Run claude auth login/)
    assert.doesNotMatch(checked.out, /claude-cli ready|Failed to authenticate/)
    assert.deepEqual(cli.calls().map(c => c.args[0]), ['--version', 'auth', '-p'])
  }
})

test('A subscription limit fails the Claude dry check without reporting an expired login', async t => {
  const cli = stub(t, { events: [init([]), limit({ status: 'rejected' }), result({ is_error: true, api_error_status: 429 })], code: 1 })
  const checked = await bench(cli)
  assert.equal(checked.code, 2, checked.out)
  assert.match(checked.out, /Could not verify the Claude Code subscription/)
  assert.doesNotMatch(checked.out, /expired|claude-cli ready/)
  assert.deepEqual(cli.calls().map(c => c.args[0]), ['--version', 'auth', '-p'])
})
