// GetFoolish/dazl-qa#31, #32 (review of PR #2193): deep health can only see a refused model key where the app's model
// calls are recorded (lib/ops/model-credential.ts). The free website read was missed once, so this reads the source:
//   1. every place the app SENDS a request to a model provider (a vendor client, or a request to a provider address)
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
// a vendor client being made, or a provider's API address in a string (the address a request is sent to)
const CLIENT = /new\s+(Anthropic|OpenAI|AnthropicBedrock|AnthropicVertex|GoogleGenerativeAI|Mistral|Groq)\s*\(/g
const ADDRESS = /['"`]https:\/\/(api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|api\.mistral\.ai|api\.groq\.com|openrouter\.ai|bedrock-runtime\.)/
function sendSite(text: string): 'client' | 'address' | null {
  const c = code(text)
  return CLIENT.test(c) ? (CLIENT.lastIndex = 0, 'client') : ADDRESS.test(c) ? 'address' : null
}
// Recorded: how each one hands its answers over.
//   client   every client is built with `fetch: retryingProviderFetch(`, whose transport records each answer
//   address  the module calls noteModelOutcome with what readProviderOutcome read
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
  'lib/evals/judge-validation-run.ts': 'offline tooling: the judge validation run an operator starts by hand from a script, on a key named for that run; it is not part of the deployed app and serves no customer',
}

test('every place that sends a request to a model provider records the answer, or is exempt with a reason', () => {
  const found = Object.fromEntries(SOURCES.flatMap(s => { const k = sendSite(s.text); return k ? [[s.rel, k]] : [] }))
  const listed = { ...RECORDED, ...Object.fromEntries(Object.keys(EXEMPT_SEND).map(f => [f, found[f] ?? 'gone'])) }
  assert.deepEqual(found, listed, 'a model provider request is sent from a file that is neither recorded nor exempt (or a listed file no longer sends one): wire it to lib/ops/model-credential.ts noteModelOutcome, or list it with the reason')
  for (const [rel, kind] of Object.entries(RECORDED)) {
    const c = code(SOURCES.find(s => s.rel === rel)!.text)
    if (kind === 'client') {
      const made = c.match(CLIENT) ?? []
      const wired = c.match(/new\s+\w+\s*\(\s*\{[^}]*\bfetch:\s*retryingProviderFetch\(/g) ?? []
      assert.equal(wired.length, made.length, `${rel}: every vendor client must be built with fetch: retryingProviderFetch(...)`)
    } else {
      assert.match(c, /\bnoteModelOutcome\(/, `${rel}: must hand the answer to noteModelOutcome`)
      assert.match(c, /\breadProviderOutcome\(/, `${rel}: must read the answer with readProviderOutcome (the one classifier)`)
    }
  }
  for (const reason of Object.values(EXEMPT_SEND)) assert.ok(reason.length > 40, 'an exemption states its reason')
  // the transport the clients use does record
  const transport = code(SOURCES.find(s => s.rel === 'lib/llm/provider-retry.ts')!.text)
  assert.match(transport, /export function retryingProviderFetch[\s\S]*\bnoteModelOutcome\(await readProviderOutcome\(/)
})

test('the check is not vacuous: a new client, a new address and an unwired client are each caught', () => {
  assert.equal(sendSite("const c = new Anthropic({ apiKey })"), 'client')
  assert.equal(sendSite("await fetch('https://api.openai.com/v1/responses', { method: 'POST' })"), 'address')
  assert.equal(sendSite("const u = `https://api.anthropic.com/v1/messages`"), 'address')
  assert.equal(sendSite("// see https://api.anthropic.com/v1/messages\nconst hosts = { 'api.anthropic.com': 1 }"), null)
  const unwired = "const client = new Anthropic({ apiKey: k, maxRetries: 0 })"
  assert.equal((unwired.match(/new\s+\w+\s*\(\s*\{[^}]*\bfetch:\s*retryingProviderFetch\(/g) ?? []).length, 0)
})

// ---- 2. where the operator's key is taken ----
const OPERATOR_KEY = /\boperatorKey\(|DAZL_TRIAL_ANTHROPIC_KEY|\badm\.key\.key\b/
// Scoped: the module names the key's owner before the call (withModelKeyOwner / setModelKeyOwner).
const SCOPED = ['lib/scan/runner.ts', 'lib/outreach/draft-llm.ts', 'lib/scan/icp-from-site.ts']
const EXEMPT_KEY: Record<string, string> = {
  'lib/scan/trial.ts': 'defines operatorKey() and uses it only to say whether free scans are configured: no model call here',
  'lib/scan/trial-site-read.ts': 'admission for the free website read: it hands the key to lib/scan/icp-from-site.ts, which makes the call and names the owner',
  'lib/billing/trial-budget.ts': 'asks only whether the operator key is set (trialFundable): no model call here',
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
  for (const reason of Object.values(EXEMPT_KEY)) assert.ok(reason.length > 40, 'an exemption states its reason')
})
