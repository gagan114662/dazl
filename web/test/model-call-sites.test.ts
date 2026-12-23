// GetFoolish/dazl-qa#31, #32 (review of PR #2193): deep health can only see a refused model key where the app's model
// calls are recorded (lib/ops/model-credential.ts). The free website read was missed once, so this reads the source:
//   1. every file that touches a model vendor (any import of a vendor's package, a vendor client, a provider host)
//      hands the answer to the recorder, or is listed here as exempt with the reason;
//   2. every place the OPERATOR'S key is taken to make a call says whose key it is (the recorder ignores a call that
//      does not), or is listed here as exempt with the reason.
// A new call site fails this test until it is wired or listed. A listed file that no longer matches fails it too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
function sources(dir: string): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) { if (name !== 'node_modules') out.push(...sources(p)); continue }
    if (/\.(ts|tsx|mts)$/.test(name) && !/\.test\./.test(name)) out.push({ rel: relative(ROOT, p).split(sep).join('/'), text: readFileSync(p, 'utf8') })
  }
  return out
}
const SOURCES = [...sources(join(ROOT, 'lib')), ...sources(join(ROOT, 'app')), ...sources(join(ROOT, 'scripts'))]
// comments say many things about providers: only code counts
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n')

// ---- 1. where a request to a model provider is sent ----
// Any of three things makes a file one that touches a model vendor (second review of PR #2193: the first version looked
// only for `new Anthropic(` and a quoted https address, and an aliased or dynamic import, a factory such as
// createAnthropic, or an address built from a variable slipped past):
//   import   any import of a model vendor's package: static, dynamic, require, type-only, under any local name
//   client   `new <VendorClient>(` by its usual name
//   host     a provider's API host anywhere in the code, quoted or not, with or without the scheme
const VENDOR_PACKAGE = String.raw`(?:@anthropic-ai\/[\w.\/-]+|@ai-sdk\/[\w.\/-]+|ai(?:\/[\w.\/-]+)?|openai(?:\/[\w.\/-]+)?|@google\/(?:generative-ai|genai)(?:\/[\w.\/-]+)?|@google-cloud\/vertexai|@mistralai\/[\w.\/-]+|groq-sdk(?:\/[\w.\/-]+)?|cohere-ai(?:\/[\w.\/-]+)?|@aws-sdk\/client-bedrock[\w-]*|@openrouter\/[\w.\/-]+|ollama(?:\/[\w.\/-]+)?|replicate|together-ai|@huggingface\/inference|langchain(?:\/[\w.\/-]+)?|@langchain\/[\w.\/-]+|llamaindex|@azure\/openai)`
const Q = '[\'"`]'
const IMPORT = new RegExp(String.raw`(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\brequire\.resolve\s*\(\s*)${Q}${VENDOR_PACKAGE}${Q}`)
const CLIENT = /new\s+(Anthropic|OpenAI|AzureOpenAI|AnthropicBedrock|AnthropicVertex|GoogleGenerativeAI|GoogleGenAI|Mistral|Groq|Cohere\w*|BedrockRuntimeClient)\s*\(/
const HOST = /api\.anthropic\.com|api\.openai\.com|openai\.azure\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|api\.mistral\.ai|api\.groq\.com|openrouter\.ai|bedrock-runtime|api\.cohere\.(ai|com)|api\.together\.(ai|xyz)|api\.x\.ai|api\.deepseek\.com|api\.perplexity\.ai|api\.fireworks\.ai|ai-gateway\.vercel\.sh/
// what a file does with a vendor, in a fixed order; [] = nothing
type Touch = 'import' | 'client' | 'host'
function touches(text: string): Touch[] {
  const c = code(text)
  return [IMPORT.test(c) ? 'import' : null, CLIENT.test(c) ? 'client' : null, HOST.test(c) ? 'host' : null].filter((x): x is Touch => x !== null)
}
// Recorded: how each one hands its answers over.
//   client   the vendor's client, built with `fetch: retryingProviderFetch(`, whose transport records each answer
//   address  the module sends the request itself and calls noteModelOutcome with what readProviderOutcome read
const RECORDED: Record<string, 'client' | 'address'> = {
  'lib/discover/agent.ts': 'client',
  'lib/discover/enrich.ts': 'client',
  'lib/discover/entail.ts': 'client',
  'lib/llm/provider.ts': 'address',
  'lib/llm/claude-web-search.ts': 'address',
  'lib/llm/spend-guard.ts': 'address',
}
const EXEMPT_SEND: Record<string, string> = {
  'lib/llm/vendors.ts': 'checks a key while a customer is typing it into Settings (list models): not a call with a saved key or the operator\'s, and its result is shown to that customer at once',
  'lib/ops/model-probe.ts': 'the deep health check\'s own no-cost request: its answer goes straight into the health answer',
  'scripts/matrix-local.mts': 'OS DNS preflight only. No request is sent to this address by the check. The real scan still records provider outcomes through its existing transports.',
  'lib/evals/judge-validation-run.ts': 'offline tooling: the judge validation run an operator starts by hand from a script, on a key named for that run; it is not part of the deployed app and serves no customer',
  'lib/legal/policy.ts': 'sends nothing: the table of outside hosts the app may contact and who runs each, which the legal pages are checked against',
  // lib/search/hermes-search.ts left this list in 1b84be2f: it no longer names api.anthropic.com; its completions go to
  // the Hermes gateway (HERMES_GATEWAY_URL), each after its own reserveScanSpend hold, so no vendor is touched here.
}
// the one way a recorded client file may use the vendor: `import Anthropic from '@anthropic-ai/sdk'` (plus type imports)
const SDK_IMPORT_OK = /^import\s+(type\s+)?(Anthropic|\{[^}]*\}|Anthropic\s*,\s*\{[^}]*\})\s+from\s+'@anthropic-ai\/sdk'$/
const WIRED = /new\s+Anthropic\s*\(\s*\{[^}]*\bfetch:\s*retryingProviderFetch\(/g
function clientProblems(text: string): string[] {
  const c = code(text), out: string[] = []
  const imports = c.match(new RegExp(String.raw`[^\n;]*(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)${Q}${VENDOR_PACKAGE}${Q}`, 'g')) ?? []
  for (const line of imports) {
    const l = line.trim()
    if (!SDK_IMPORT_OK.test(l)) out.push(`vendor import not of the one allowed form: ${l}`)
    else if (!/^import\s+type\b/.test(l) && /\{[^}]*\b(?!type\b)\w+/.test(l.replace(/\btype\s+\w+\s*,?/g, ''))) out.push(`a value other than the default client is imported: ${l}`)
  }
  const made = c.match(/new\s+Anthropic\s*\(/g) ?? [], wired = c.match(WIRED) ?? []
  if (made.length === 0) out.push('no client is built here')
  if (wired.length !== made.length) out.push('every vendor client must be built with fetch: retryingProviderFetch(...)')
  if (/\bcreate(Anthropic|OpenAI|Google\w*|Mistral|Groq|Cohere|AmazonBedrock|OpenRouter|Gateway)\s*\(/.test(c)) out.push('a provider factory is called')
  return out
}

test('every file that touches a model vendor (an import, a client, a provider host) records the answer, or is exempt with a reason', () => {
  const found = SOURCES.filter(s => touches(s.text).length).map(s => s.rel).sort()
  assert.deepEqual(found, [...Object.keys(RECORDED), ...Object.keys(EXEMPT_SEND)].sort(), 'a file imports a model vendor\'s package or names a provider host and is neither recorded nor exempt (or a listed file no longer does): wire it to lib/ops/model-credential.ts noteModelOutcome, or list it with the reason')
  for (const [rel, kind] of Object.entries(RECORDED)) {
    const text = SOURCES.find(s => s.rel === rel)!.text, c = code(text)
    if (kind === 'client') assert.deepEqual(clientProblems(text), [], rel)
    else {
      assert.deepEqual(touches(text), ['host'], `${rel}: sends the request itself, so it must not also bring in a vendor client`)
      // spend-guard.ts is bundled for the browser: it reports through provider-outcome.ts, where the record listens
      assert.match(c, rel === 'lib/llm/spend-guard.ts' ? /\breportProviderOutcome\(/ : /\bnoteModelOutcome\(/, `${rel}: must hand the answer to noteModelOutcome`)
      assert.match(c, /\breadProviderOutcome\(/, `${rel}: must read the answer with readProviderOutcome (the one classifier)`)
    }
  }
  // an exempt file states why, and brings in no vendor package (an exemption is for an address, not for a client)
  for (const [rel, reason] of Object.entries(EXEMPT_SEND)) {
    assert.ok(reason.length > 40, 'an exemption states its reason')
    assert.deepEqual(touches(SOURCES.find(s => s.rel === rel)!.text), ['host'], `${rel}: exempt for the address it names only`)
  }
  assert.match(code(SOURCES.find(s => s.rel === 'lib/ops/model-credential.ts')!.text), /^listenForProviderOutcomes\(noteModelOutcome\)$/m, 'the record listens for what browser-safe modules report')
  // the transport the clients use does record
  const transport = code(SOURCES.find(s => s.rel === 'lib/llm/provider-retry.ts')!.text)
  assert.match(transport, /export function retryingProviderFetch[\s\S]*\bnoteModelOutcome\(await readProviderOutcome\(/)
})

test('the check is not vacuous: every way of reaching a vendor found in review is caught', () => {
  const caught: Record<string, string> = {
    'a client': "const c = new Anthropic({ apiKey })",
    'an aliased default import': "import Claude from '@anthropic-ai/sdk'\nconst c = new Claude({ apiKey })",
    'a renamed named import': "import { Anthropic as A } from '@anthropic-ai/sdk'\nconst c = new A({ apiKey })",
    'a namespace import': "import * as sdk from 'openai'\nconst c = new sdk.default({ apiKey })",
    'a dynamic import': "const { default: SDK } = await import('@anthropic-ai/sdk')\nconst c = new SDK({ apiKey })",
    'a dynamic import, template quotes': "const m = await import(`@anthropic-ai/sdk`)",
    'require': "const SDK = require('@anthropic-ai/sdk')",
    'a subpath': "import { Messages } from '@anthropic-ai/sdk/resources/messages'",
    'a side-effect import': "import 'openai/shims/node'",
    'a provider factory': "import { createAnthropic } from '@ai-sdk/anthropic'\nconst model = createAnthropic({ apiKey })('claude-sonnet-4-5')",
    'the ai package': "import { generateText } from 'ai'",
    'a type-only import': "import type Anthropic from '@anthropic-ai/sdk'",
    'another vendor': "import { GoogleGenAI } from '@google/genai'",
    'an address': "await fetch('https://api.openai.com/v1/responses', { method: 'POST' })",
    'an address in a template': "const u = `https://api.anthropic.com/v1/messages`",
    'an address built from a variable': "const HOST = 'api.anthropic.com'\nawait fetch('https://' + HOST + '/v1/messages')",
    'an address built from parts': "const u = new URL('/v1/messages', `https://${['api', 'anthropic', 'com'].join('.')}`)\nconst h = { host: 'api.anthropic.com' }",
    'a host in a table': "const hosts = { 'api.anthropic.com': 1 }",
  }
  for (const [name, src] of Object.entries(caught)) assert.notDeepEqual(touches(src), [], name)
  // not a vendor: a comment, a look-alike package, the word in prose
  for (const src of ["// see https://api.anthropic.com/v1/messages\nconst x = 1", "import { x } from 'ai-utils'", "import y from './openai'", "const said = 'we use ai'", "import z from '../lib/llm/anthropic.ts'"]) assert.deepEqual(touches(src), [], src)
  // in a file listed as a recorded client, each of these is a failure
  const good = "import Anthropic from '@anthropic-ai/sdk'\nconst client = new Anthropic({ apiKey: k, maxRetries: 0, fetch: retryingProviderFetch(f) })"
  assert.deepEqual(clientProblems(good), [])
  assert.deepEqual(clientProblems("import type Anthropic from '@anthropic-ai/sdk'\n" + good), [])
  for (const bad of [
    "import Anthropic from '@anthropic-ai/sdk'\nconst client = new Anthropic({ apiKey: k, maxRetries: 0 })",
    "import Claude from '@anthropic-ai/sdk'\nconst client = new Claude({ apiKey: k })",
    good + "\nconst { default: SDK } = await import('@anthropic-ai/sdk')\nconst other = new SDK({ apiKey: k })",
    good + "\nimport { createAnthropic } from '@ai-sdk/anthropic'\nconst m = createAnthropic({ apiKey: k })",
    good + "\nimport OpenAI from 'openai'\nconst o = new OpenAI({ apiKey: k })",
    "import Anthropic, { AnthropicBedrock } from '@anthropic-ai/sdk'\nconst client = new Anthropic({ fetch: retryingProviderFetch(f) })",
  ]) assert.notDeepEqual(clientProblems(bad), [], bad)
})

// ---- 2. where the operator's key is taken ----
const OPERATOR_KEY = /\boperatorKey\(|DAZL_TRIAL_ANTHROPIC_KEY|\badm\.key\.key\b/
// Scoped: the module names the key's owner before the call (withModelKeyOwner / setModelKeyOwner).
const SCOPED = ['lib/scan/runner.ts', 'lib/outreach/draft-llm.ts', 'lib/scan/icp-from-site.ts']
const EXEMPT_KEY: Record<string, string> = {
  'lib/scan/trial.ts': 'defines operatorKey() and uses it only to say whether free scans are configured: no model call here',
  'lib/scan/trial-site-read.ts': 'admission for the free website read: it hands the key to lib/scan/icp-from-site.ts, which makes the call and names the owner',
  'lib/billing/trial-budget.ts': 'asks only whether the operator key is set (trialFundable): no model call here',
  'lib/llm/model-access.ts': 'hands the operator key out only after DAZL_MODEL_ACCESS=api_key, to callers that establish a customer owner scope and switch that request-local scope to platform before the model call',
  'lib/ops/health-deep.ts': 'the deep health check itself: reads only whether the key is set',
  'lib/ops/model-probe.ts': 'the deep health check\'s own no-cost request with the operator key: its answer goes straight into the health answer',
  'scripts/discover-bench.mts': 'a benchmark a developer runs by hand on their own machine; the operator key is only its last fallback, and nothing it does reaches the deployed app\'s store',
  'scripts/matrix-local.mts': 'a local benchmark on a throwaway in-memory store, run by hand; the operator key is only its last fallback',
}

test('every place that takes the operator\'s key for a model call names whose key it is, or is exempt with a reason', () => {
  const found = SOURCES.filter(s => OPERATOR_KEY.test(code(s.text))).map(s => s.rel).sort()
  assert.deepEqual(found, [...SCOPED, ...Object.keys(EXEMPT_KEY)].sort(), 'the operator\'s key is used in a file that neither names the key owner for the health record nor is exempt (or a listed file no longer uses it)')
  for (const rel of SCOPED) assert.match(code(SOURCES.find(s => s.rel === rel)!.text), /\b(withModelKeyOwner|setModelKeyOwner)\(/, `${rel}: must name the key owner (lib/ops/model-credential.ts)`)
  // each scoped module says the key is the app's own somewhere: 'trial' or 'platform'
  for (const rel of SCOPED) assert.match(code(SOURCES.find(s => s.rel === rel)!.text), /(setModelKeyOwner\('platform'\)|owner: [^,}]*'(trial|platform)')/, `${rel}: must mark the operator's key as the app's own`)
  // The exemption of lib/llm/model-access.ts holds only while its callers create a real
  // request-local scope and then switch that scope when the platform key is selected.
  for (const rel of ['lib/replies/threads.ts', 'lib/outreach/sequences.ts', 'lib/talk/turn.ts']) {
    const src = code(SOURCES.find(s => s.rel === rel)!.text)
    assert.match(src, /withModelKeyOwner\(/, `${rel}: must establish a request-local key-owner scope`)
    assert.match(src, /setModelKeyOwner\('platform'\)/, `${rel}: must mark the platform key as the app's own`)
  }
  for (const reason of Object.values(EXEMPT_KEY)) assert.ok(reason.length > 40, 'an exemption states its reason')
})
