// GetFoolish/dazl-qa#48: every place that settles a model call's reservation uses the one refusal rule
// (lib/llm/provider-refusal.ts). A request the provider refused before running anything settles at $0; anything else is
// handled as before. The discovery step itself is covered by test/refused-call-not-billed-48.test.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { runClaudeWebSearch } from '../lib/llm/claude-web-search.ts'
import { anthropicProvider, ProviderError } from '../lib/llm/provider.ts'
import { classifyProviderFailure } from '../lib/llm/provider-refusal.ts'
import { runWithScanSpend, scanCapConfig, spendAttemptRejected } from '../lib/scan/spend-cap.ts'
import { runDiscovery, type DiscoveryDeps } from '../lib/discover/run.ts'
import Anthropic from '@anthropic-ai/sdk'
import { asStreaming } from './helpers/claude-sse.ts'

const REQ = 'req_011CSHoEeqs5C35K2UUqR7Fy'
const CREDIT = 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.'
const envelope = (type: string, message = CREDIT) => ({ type: 'error', error: { type, message }, request_id: REQ })
const refusal = (status: number, type: string) => Response.json(envelope(type, status === 400 || status === 402 ? CREDIT : 'The request was refused.'), { status, headers: { 'request-id': REQ } })

// ---- the direct web search call (lib/llm/claude-web-search.ts) ----
async function search(answer: () => Response) {
  const log: string[] = []
  const fetchImpl = asStreaming((async (url: unknown) => String(url).endsWith('/count_tokens') ? Response.json({ input_tokens: 1500 }) : answer()) as typeof fetch)
  const reserve = () => ({ settle: (usd: number) => { log.push('settle:' + usd.toFixed(4)) }, uncertain: () => { log.push('uncertain') }, rejected: (status: number, ranNothing?: boolean) => { log.push(`rejected:${status}:${ranNothing === true ? 'ran_nothing' : 'kept'}`) } })
  let code: string | undefined
  try { await runClaudeWebSearch('not-an-api-key', 'Fixture request', reserve, fetchImpl, undefined, { wait: async () => {}, random: () => 0 }) } catch (e) { code = (e as { code?: string }).code }
  return { log, code }
}
for (const [status, type] of [[400, 'invalid_request_error'], [402, 'billing_error'], [404, 'not_found_error'], [413, 'request_too_large']] as const) {
  test(`#48 web search: a ${status} ${type} refusal gives the reservation back and ends as a refusal`, async () => {
    assert.deepEqual(await search(() => refusal(status, type)), { log: [`rejected:${status}:ran_nothing`], code: 'provider_refused' })
  })
}
test('#48 web search: a refused key in the provider envelope gives the reservation back; a bare 401 keeps it', async () => {
  assert.deepEqual(await search(() => refusal(401, 'authentication_error')), { log: ['rejected:401:ran_nothing'], code: 'key_rejected' })
  assert.deepEqual(await search(() => new Response('denied', { status: 401 })), { log: ['rejected:401:kept'], code: 'key_rejected' })
})
test('#48 web search controls: a 500, a 529 and a bare 400 stay uncertain', async () => {
  for (const a of [() => refusal(500, 'api_error'), () => refusal(529, 'overloaded_error'), () => new Response('<html>Bad Request</html>', { status: 400 })])
    assert.deepEqual(await search(a), { log: ['uncertain'], code: 'request_uncertain' })
})

// ---- a model completion inside a scan (lib/llm/provider.ts) ----
async function completion(answer: () => Response) {
  const db = new Database(':memory:')
  try {
    migrateAllSqlite(db)
    db.prepare("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts,query) VALUES ('job','T','Fixture','Test','Test','running',1,'Find example companies')").run()
    let err: unknown = null, rejected: number | null = null
    await runWithScanSpend({ db, jobId: 'job', tenantId: 'T', attempt: 1, cap: scanCapConfig({}), accountLimits: null }, async () => {
      try { await anthropicProvider.completeDetailed!('sk-ant-fixture', 'Is this a dental clinic?', (async () => answer()) as typeof fetch, 10) } catch (e) { err = e }
      rejected = spendAttemptRejected()
    })
    const row = db.prepare("SELECT status, actual_usd FROM scan_spend_calls WHERE scan_job_id = 'job'").get() as { status: string; actual_usd: number | null }
    const job = db.prepare("SELECT spend_cap_reserved_usd AS cap FROM scan_jobs WHERE id = 'job'").get() as { cap: number }
    return { row, held: job.cap > 0, rejected, err: err as ProviderError }
  } finally { db.close() }
}
test('#48 completion: a refusal the provider proves (credit, billing) settles at $0 and stops the attempt as a refusal', async () => {
  for (const [status, type] of [[400, 'invalid_request_error'], [402, 'billing_error'], [422, 'invalid_request_error']] as const) {
    const r = await completion(() => refusal(status, type))
    assert.deepEqual([r.row, r.held, r.rejected], [{ status: 'settled', actual_usd: 0 }, false, status], `${status} ${type}`)
    assert.ok(r.err instanceof ProviderError && r.err.charge === 'rejected')
    assert.deepEqual(classifyProviderFailure(r.err), { ran: 'no', status, errorType: type }, 'the failure log reads the status and the type from it')
    assert.ok(!r.err.message.includes('credit'))
  }
})
test('#48 completion controls: a bare 400 keeps its reserve as before; a 402 without the envelope and a 500 stay uncertain', async () => {
  const bare = await completion(() => new Response('{}', { status: 400 }))
  assert.deepEqual([bare.row, bare.held, bare.rejected], [{ status: 'kept', actual_usd: null }, true, 400])
  for (const a of [() => new Response('{}', { status: 402 }), () => refusal(500, 'api_error')]) {
    const r = await completion(a)
    assert.deepEqual([r.row, r.held, r.rejected], [{ status: 'reserved', actual_usd: null }, true, null])
  }
})

// ---- inside one discovery run (lib/discover/run.ts): a later step the provider refused did not run ----
const input = { query: 'dental practices in Ohio' }
const empty = { leads: [], seen: [], usage: { usd: 0.05, searches: 1, requests: 1 }, stop: 'done', model: 'stub', note: null }
const deps = (discover: unknown): DiscoveryDeps => ({ apiKey: 'sk-test', discover: discover as never, enrich: null, judge: null })
test('#48 discovery: a second pass the provider refused is not "unaccounted": the run keeps the cost it knows', async () => {
  let n = 0
  const run = await runDiscovery(input, { maxUsd: 5, wantShown: 5 }, deps(async () => { n++; if (n === 1) return empty; throw Anthropic.APIError.generate(400, envelope('invalid_request_error'), CREDIT, new Headers({ 'request-id': REQ })) }))
  assert.equal(n, 2)
  assert.notEqual(run.accountingUncertain, true, 'a refused request cost nothing, so nothing is unaccounted for')
  assert.notEqual(run.discoveryUncertain, true)
  assert.equal(run.usd, 0.05, 'the first pass is counted at what it cost')
})
test('#48 discovery control: a second pass that failed with a 500 is still unaccounted', async () => {
  let n = 0
  const run = await runDiscovery(input, { maxUsd: 5, wantShown: 5 }, deps(async () => { n++; if (n === 1) return empty; throw Anthropic.APIError.generate(500, envelope('api_error', 'x'), 'x', new Headers({ 'request-id': REQ })) }))
  assert.equal(run.accountingUncertain, true)
})
