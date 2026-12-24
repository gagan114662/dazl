// A search service, a model gateway and company pages that never leave the process, for tests of how a search ends at its
// spending limit. Every model answer reports the tokens the test asks for, so what a call costs is the test's choice, and
// every request is recorded with the step it belonged to and the company it was about.
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { CODEX_MODEL } from '../../lib/llm/chatgpt-test.ts'

export const GATEWAY = 'http://hermes.fixture.test:8900/api/hermes/analyze'
export const SEARCH = 'http://search.fixture.test:8001'
export const CONTRACT = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
// Sets the addresses the search engine reads when it is first imported. A test file calls this before importing the engine.
export function gatewayEnv(): void {
  process.env.HERMES_GATEWAY_URL = GATEWAY
  process.env.HERMES_SEARCH_URL = SEARCH
  process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
  process.env.DAZL_BUYER_RESEARCH_AGENT = '1'
  // The fit-and-area question before each company's research is tested on its own (test/p1-fit-precheck.test.ts).
  process.env.DAZL_BUYER_FIT_CHECK = '0'
  process.env.HERMES_COMPLETION_BACKOFF_MS = '1'
  // Waiting out a restarted gateway is tested on its own (test/gateway-restart-2124.test.ts); the other tests expect an outage to end the step at once.
  process.env.DAZL_GATEWAY_OUTAGE_WAIT_MS = '0'
  // Taking up research again after the service stopped answering is tested on its own (test/search-resume-2124.test.ts); the
  // other tests expect a research outage to end the search.
  process.env.DAZL_RESEARCH_RESUME_MS = '0'
}

// kind: the step (plan, venues, candidates, fit question, research turn, same-place question). company: the company a research
// turn or fit question is about.
// turn: which of that company's research turns this is (1 for the first). n: the request's place among all model requests.
export interface ModelCall { kind: string; company: string | null; turn: number; n: number }
export interface Tokens { input_tokens: number; output_tokens: number }
export interface World {
  docs: { url: string; title: string; snippet: string; host: string }[]
  companies: string[]
  readPage: (url: string) => Promise<{ url: string; title: string; page_age: null; text: string } | null>
  fetch: typeof fetch
  calls: ModelCall[]
  classifiedUrls: Set<string>
  flight: { now: number; peak: number }
  // The most companies whose research turns were waiting for an answer at the same moment; flight counts every request.
  companiesInFlight: { peak: number }
}
// usd -> the input tokens that cost exactly that on the fixture's model (US$3 a million input tokens).
export const costing = (usd: number): Tokens => ({ input_tokens: Math.round(usd / 3 * 1e6), output_tokens: 0 })

export interface WorldOptions {
  companies: number
  // What each model request reports it used (default: a third of a cent).
  usage?: (call: ModelCall) => Tokens
  // A company whose first research turn confirms the company only (no person yet), so its research goes on to a second turn.
  twoTurns?: (company: string) => boolean
  // Runs when a model request arrives, before it is answered: return a Response to answer it yourself (a refusal, an error),
  // throw to drop the connection, or return nothing for the ordinary answer.
  onModel?: (call: ModelCall) => Response | void | Promise<Response | void>
  // How long the gateway takes to answer, so that several requests are in flight at once.
  holdMs?: number
  // The gateway is the operator's flat-plan link (lib/llm/chatgpt-test.ts): its health offers the route and every answer comes
  // from the plan's model, which costs a search nothing. The search must also run inside withChatgptTest for a listed account.
  flatPlan?: boolean
}

export function world(opts: WorldOptions): World {
  const docs = Array.from({ length: opts.companies }, (_, i) => {
    const host = `buyer${i}.fixture.test`
    return { url: `https://${host}/team`, title: `Buyer ${i} Offices`, snippet: `Buyer ${i} Offices operates an Oakville office for forty staff.`, host }
  })
  const calls: ModelCall[] = [], flight = { now: 0, peak: 0 }, turns = new Map<string, number>()
  const researching = new Map<string, number>(), companiesInFlight = { peak: 0 }
  const classifiedUrls = new Set<string>()
  const answered = (value: unknown, tokens: Tokens) => Response.json({ text: JSON.stringify(value), model: opts.flatPlan ? CODEX_MODEL : 'claude-sonnet-4-6', usage: { ...tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  const fake = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(opts.flatPlan ? { ...CONTRACT, codex_test: true } : CONTRACT)
    const b = JSON.parse(String(init?.body)) as { queries?: string[]; prompt?: string; response_kind?: string }
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries((b.queries ?? []).map(q => [q, docs.map(({ url, title, snippet }) => ({ url, title, snippet }))])))
    assert.equal(u.hostname, 'hermes.fixture.test', 'no other service is called')
    const asked = String(b.response_kind), prompt = String(b.prompt)
    // The fit-and-area question goes out as a research turn (lib/search/buyer-research-agent.ts) but names its company only in
    // the page text it carries, which starts with the company's name (readPage below).
    const fit = asked === 'buyer_research_turn' && prompt.startsWith('Decide two things about ONE organisation')
    const kind = fit ? 'buyer_fit' : asked
    const buyer = kind === 'buyer_research_turn' ? JSON.parse(prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]) as { company: string; evidence_url: string } : null
    const doc = buyer ? docs.find(d => d.url === buyer.evidence_url)! : fit ? docs.find(d => prompt.includes(d.title + '. Dana Ruiz')) ?? null : null
    const turn = buyer && doc ? (turns.get(doc.title) ?? 0) + 1 : 0
    if (buyer && doc) turns.set(doc.title, turn)
    const call: ModelCall = { kind, company: doc?.title ?? null, turn, n: calls.length + 1 }
    calls.push(call)
    flight.now++; flight.peak = Math.max(flight.peak, flight.now)
    if (call.company) { researching.set(call.company, (researching.get(call.company) ?? 0) + 1); companiesInFlight.peak = Math.max(companiesInFlight.peak, researching.size) }
    try {
      if (opts.holdMs) await new Promise(resolve => setTimeout(resolve, opts.holdMs))
      const own = await opts.onModel?.(call)
      if (own) return own
      const tokens = opts.usage?.(call) ?? costing(0.003)
      if (kind === 'buyer_venues') return answered({ venues: [] }, tokens)
      if (kind === 'buyer_company_plan') return answered({ seller_category: 'bread supplier', buyer_types: ['offices'], buyer_contacts: ['Office Manager'], location: 'Oakville', search_queries: ['office teams Oakville'] }, tokens)
      if (kind === 'buyer_candidates') {
        const batch = JSON.parse(prompt.split('EVIDENCE: ')[1]) as { title: string; url: string }[]
        for (const page of batch) classifiedUrls.add(page.url)
        return answered({ candidates: batch.map(p => ({ company: p.title, evidence_url: p.url, signal: p.title + ' operates an Oakville office for forty staff.', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })) }, tokens)
      }
      if (kind === 'buyer_same_places') return answered({ groups: [] }, tokens)
      if (fit) return answered({ action: 'finish', record: { competitive_relation: 'end_buyer', located_in: null, area: null, primary_business_quote: null } }, tokens)
      assert.ok(doc, 'a research turn names its company')
      const quote = doc.title + ' operates an Oakville office for forty staff.'
      const proofOnly = !!opts.twoTurns?.(doc.title) && turn === 1
      return answered({ action: 'finish', record: {
        canonical_company: doc.title, domain: doc.host, person: proofOnly ? null : 'Dana Ruiz', title: proofOnly ? null : 'Office Manager', person_source_url: proofOnly ? null : doc.url,
        email: proofOnly ? null : 'dana.ruiz@' + doc.host, email_source_url: proofOnly ? null : doc.url, evidence_url: doc.url, evidence_quote: quote, signal: quote,
        why: 'Workplace breakfast supplies for its forty staff.', competitive_relation: 'end_buyer', status: 'complete' } }, tokens)
    } finally {
      flight.now--
      if (call.company) { const left = researching.get(call.company)! - 1; if (left) researching.set(call.company, left); else researching.delete(call.company) }
    }
  }) as typeof fetch
  return {
    docs, companies: docs.map(d => d.title), calls, classifiedUrls, flight, companiesInFlight, fetch: fake,
    readPage: async url => { const d = docs.find(x => x.url === url); return d ? { url, title: d.title, page_age: null, text: `${d.title}. Dana Ruiz, Office Manager. dana.ruiz@${d.host}. ${d.snippet}` } : null },
  }
}

// One search as a real scan job: an in-memory store with every migration, an account with a saved key, the job claimed as a
// worker claims it. The test runs it with runJob(scan.db, scan.job, scan.deps) while globalThis.fetch is the world's.
export interface Scan {
  db: Database.Database
  id: string
  job: NonNullable<ReturnType<typeof import('../../lib/scan/runner.ts').claimKeyedJob>>
  deps: import('../../lib/scan/runner.ts').RunDeps
  row: () => { status: string; error: string | null; attempts: number; candidates: number | null; verified: number | null; needs_review: number | null; spent: number; refusals: number }
  leads: () => { id: string; company: string; review_reason: string | null }[]
  report: () => Record<string, unknown> & { stop?: Record<string, unknown> | null; discover?: Record<string, unknown> | null }
  calls: () => { kind: string; status: string; reason: string | null; reserve_usd: number; actual_usd: number | null }[]
  // What the search's own page is given about it (lib/scan/status-read-service.ts): the recorded outcome and its words.
  shown: () => Promise<{ status: string; error: string | null; lead_count: number; outcome: { kind: string; label: string; detail?: string; partial?: string; spend_limit?: true } }>
}
export async function scanOf(w: World, account = 'acct-ordinary', setUp?: (db: Database.Database, id: string) => void): Promise<Scan> {
  const { migrateAllSqlite } = await import('../../lib/db/sqlite-migrations.ts')
  const { saveKey } = await import('../../lib/llm/key-store.ts')
  const { createQueryJob } = await import('../../lib/scan/store.ts')
  const { claimKeyedJob } = await import('../../lib/scan/runner.ts')
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, account, 'anthropic', 'sk-ant-fixture', master)
  const id = createQueryJob(db, account, { query: 'bakery Oakville', seller: 'Office bakery catering' })
  setUp?.(db, id)
  const job = claimKeyedJob(db, id)
  assert.ok(job, 'the job was claimed')
  return {
    db, id, job,
    // discover: true is how a fenced test runs the lane; the page reader is the world's, as for every other step of a scan
    deps: { master, discover: true, fetchPage: async url => { const page = await w.readPage(url); return page ? { title: page.title, text: page.text, retrievedAt: 0 } : { fail: 'error' } } },
    row: () => db.prepare('SELECT status, error, attempts, candidates, verified, needs_review, spend_cap_reserved_usd AS spent, spend_cap_refusals AS refusals FROM scan_jobs WHERE id = ?').get(id) as ReturnType<Scan['row']>,
    leads: () => db.prepare('SELECT id, company, review_reason FROM leads WHERE scan_job_id = ? ORDER BY company').all(id) as ReturnType<Scan['leads']>,
    report: () => { const r = db.prepare('SELECT report FROM scan_run_report WHERE job_id = ? ORDER BY attempt DESC LIMIT 1').get(id) as { report: string } | undefined; return r ? JSON.parse(r.report) : {} },
    calls: () => db.prepare('SELECT kind, status, reason, reserve_usd, actual_usd FROM scan_spend_calls WHERE scan_job_id = ? ORDER BY created_at, rowid').all(id) as ReturnType<Scan['calls']>,
    shown: async () => {
      const { readScanStatus } = await import('../../lib/scan/status-read-service.ts')
      const { sqliteDb } = await import('../../lib/db/client.ts')
      return await readScanStatus(sqliteDb(db), account, id) as unknown as Awaited<ReturnType<Scan['shown']>>
    },
  }
}
// Sets the named settings for the length of one test and puts back what was there.
export async function withEnv<T>(set: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(set).map(k => [k, process.env[k]]))
  for (const [k, v] of Object.entries(set)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  try { return await run() } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}
