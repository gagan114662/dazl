// A copy of captured scan traces (scan_traces, capture.ts) in TrajectDB, the trajectory store kept beside the search service,
// as OTLP spans: one root span per run attempt and one span per recorded step, so search steps can be compared across runs.
// The copy holds what each step did and nothing a page or a person said: its kind and name, its time, whether it worked, its
// cost and token use, its counts and codes, and a web address only as its host. A search's queries are counted, never copied:
// a plan query can repeat the request, and a company's research may search for a person by name. No page text,
// prompt, reply, lead, contact, company name or tenant id is copied, whatever the stored span holds. The request is never
// copied: redaction (capture.ts) learns names only from model replies and saved leads, so a name in the request of a search that
// failed early is still in it. The root span carries an id derived from the request instead, so the runs of one request can be
// grouped. A lead decision carries even the host only as a hash (hostHash).
// Each accepted lead adds a lead.readiness row (Ready or not, its route, whether it is dated, why not Ready), and the root carries the
// search's six scores (searchScores), so TrajectDB shows where a search loses companies: proposed -> accepted -> named -> reachable -> Ready.
import { createHash } from 'node:crypto'
import { exportedReadinessReason } from './readiness-reasons.ts'
import { isTracedPageRead, pageReadFailure } from './page-read-failure.ts'
import type { Span, Trace } from './trace.ts'

export interface TraceRow { id: string; job_id: string; attempt: number; created_at: number }
type Value = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean }
export interface Attribute { key: string; value: Value }
export interface OtlpSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number
  startTimeUnixNano: string; endTimeUnixNano: string; attributes: Attribute[]; status: { code: 1 } | { code: 2; message: string }
}
export const SERVICE = 'dazl-scan'

const hex = (s: string, n: number) => createHash('sha256').update(s).digest('hex').slice(0, n)
// The TrajectDB trace of a stored trace, and the id every run of one request shares (the loop's dataset items carry it too).
export const traceIdOf = (id: string): string => hex(`dazl.scan_trace:${id}`, 32)
export const requestGroup = (request: string): string | undefined => request.trim() ? hex(request.trim().toLowerCase(), 12) : undefined
const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const int = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) ? v : null
// A value that is one of the code's own words (a stage, a reason, a proof state), never free text.
const code = (v: unknown): string | null => typeof v === 'string' && /^[a-z][a-z0-9_.:-]{0,79}$/.test(v) ? v : null
const host = (v: unknown): string | null => { try { return typeof v === 'string' ? new URL(v).hostname.toLowerCase() || null : null } catch { return null } }
// A lead decision names a company by its website, so it carries the host only as this hash: the same host gives the same value in
// every search and release, so decisions can be grouped by company, and the address is never stored. It is unkeyed: it keeps the
// address from a reader of the store, but anyone who guesses a host can confirm it.
const hostHash = (v: unknown): string | null => { const h = host(v); return h ? hex(`dazl.host:${h}`, 16) : null }
// Runtime errors whose words are fixed by the platform; any other free-text error is copied only as `error`.
const PLATFORM_ERRORS = /^(fetch failed|the operation was aborted( due to timeout)?|this operation was aborted|terminated)$/i
const errorCode = (e: string): string => code(e) ?? (PLATFORM_ERRORS.test(e) ? e.toLowerCase().replace(/ /g, '_') : 'error')
const isPageReadSpan = (s: Span) => s.kind === 'page_read' && isTracedPageRead(s.name)

function attrs(fields: Record<string, string | number | boolean | null | undefined>): Attribute[] {
  const out: Attribute[] = []
  for (const [key, v] of Object.entries(fields)) {
    if (v === null || v === undefined) continue
    out.push({ key, value: typeof v === 'string' ? { stringValue: v } : typeof v === 'boolean' ? { boolValue: v } : Number.isSafeInteger(v) ? { intValue: String(v) } : { doubleValue: v } })
  }
  return out
}

const LOOKUP_COUNTS = ['held', 'barred', 'already', 'over_cap', 'asked', 'found', 'not_theirs', 'none', 'uncertain'] as const
const OPERATION: Record<string, string> = { model: 'chat', model_call: 'chat', research: 'invoke_agent' }
// What one step says about itself in the copy, by its kind. Unknown fields of a stored span are never copied.
function stepFields(s: Span): Record<string, string | number | boolean | null | undefined> {
  const input = obj(s.input), output = obj(s.output)
  const base = { 'dazl.kind': s.kind, 'dazl.step': s.name, 'tool.name': s.kind === 'model' || s.kind === 'model_call' ? undefined : s.name, 'gen_ai.operation.name': OPERATION[s.kind] ?? 'execute_tool', 'trajectdb.step_index': s.seq, 'dazl.ok': !s.error }
  // Only a model call carries gen_ai.usage.cost_usd, the store's own cost column, so the column summed over a run is what the run
  // spent. A company's research is the sum of its own model calls, so its cost is carried as dazl.cost_usd and never counted twice.
  const cost = typeof s.cost_usd === 'number' ? s.cost_usd : undefined, known = s.cost_usd === undefined ? undefined : typeof s.cost_usd === 'number'
  const priced = { 'gen_ai.usage.cost_usd': cost, 'dazl.cost_known': known }
  switch (s.kind) {
    case 'search': {
      const queries = Array.isArray(input.queries) ? input.queries.filter((q): q is string => typeof q === 'string') : []
      const hits = Array.isArray(output.hits) ? output.hits.map(int) : null
      return { ...base, 'dazl.queries': s.name === 'web.search' ? queries.length : undefined,
        'dazl.locale': code(input.locale), 'dazl.hits': hits && hits.every(h => h !== null) ? hits.reduce((a, b) => a! + b!, 0) : undefined,
        'dazl.companies': int(output.companies), 'dazl.with_website': int(output.with_website), 'dazl.with_email': int(output.with_email) }
    }
    case 'page_read':
      return { ...base, 'url.domain': host(input.url), 'dazl.read': typeof output.read === 'boolean' ? output.read : undefined, 'dazl.chars': int(output.chars),
        'dazl.reason': isPageReadSpan(s) ? pageReadFailure(s.error) : undefined,
        'dazl.companies': int(input.companies), 'dazl.sites': int(output.sites), 'dazl.pages_read': int(output.read), 'dazl.with_person': int(output.with_person), 'dazl.with_email': int(output.with_email), 'dazl.not_saved': int(output.not_saved), 'dazl.stopped': code(output.stopped) }
    case 'model_call':
      return { ...base, ...priced, 'dazl.stage': code(input.stage), 'dazl.prompt_bytes': int(input.prompt_bytes), 'gen_ai.response.model': code(output.model),
        'gen_ai.usage.input_tokens': int(output.input_tokens), 'gen_ai.usage.output_tokens': int(output.output_tokens),
        'gen_ai.usage.cache_read.input_tokens': int(output.cache_read_tokens), 'gen_ai.usage.cache_creation.input_tokens': int(output.cache_write_tokens) }
    case 'model': {
      const usage = obj(output.usage)
      return { ...base, ...priced, 'dazl.stage': code(input.stage), 'gen_ai.response.model': code(output.model),
        'gen_ai.usage.input_tokens': int(usage.input_tokens), 'gen_ai.usage.output_tokens': int(usage.output_tokens) }
    }
    case 'research':
      return { ...base, 'dazl.cost_usd': cost, 'dazl.cost_known': known, 'url.domain': host(input.url), 'dazl.proof': code(output.proof), 'dazl.saved': typeof output.saved === 'boolean' ? output.saved : undefined,
        'dazl.reason': code(output.reason), 'dazl.turns': int(output.turns), 'dazl.pages_read': int(output.pages_read), 'dazl.questions': int(output.questions) }
    case 'lookup':
      return { ...base, 'dazl.stopped': code(output.stopped), 'dazl.skipped': code(output.skipped), ...Object.fromEntries(LOOKUP_COUNTS.map(k => [`dazl.lookup.${k}`, int(output[k])])) }
    case 'http': case 'page': case 'source_http':
      return { ...base, 'url.domain': host(input.url), 'http.request.method': code(typeof input.method === 'string' ? input.method.toLowerCase() : null), 'http.response.status_code': int(output.status) }
  }
}

// The spans of one stored trace. Ids are derived from the stored trace's id, so copying the same row again replaces its earlier copy.
// The fate of each company a search looked at, from its run report (lib/scan/run-report.ts): `verified`, `review:<reason>`,
// `dropped:<reason>`. Copied as a hash of the website's host, the decision and the reason's own code; never a name, address or free text.
export function decisionSpans(t: Trace, decisions: readonly { url?: string; fate?: string }[], endNs: string): OtlpSpan[] {
  const traceId = traceIdOf(t.id), rootId = hex(`${t.id}:root`, 16)
  // The report holds what was ruled out; the leads the search kept, or held for review, are in its own output.
  const kept = (t.output?.leads ?? []).map((l, i) => {
    const fate = l.review_reason ? `review:${l.review_reason}`
      : `verified:${l.readiness?.ready === true ? 'ready' : exportedReadinessReason(l.readiness?.reason)}`
    return { id: `kept:${i}`, url: l.source_url, fate }
  })
  const ruled = decisions.map((d, i) => ({ id: `decision:${i}`, url: d.url, fate: d.fate })).filter(d => !kept.length || String(d.fate).startsWith('dropped'))
  // Companies cut while sorting were never leads and are not in the report: the 'sorting' step holds their host and reason.
  const sorted = (t.spans ?? []).filter(s => s.name === 'sorting').flatMap(s => ((obj(s.output).decisions ?? []) as { host?: string | null; reason?: string }[])
    .map((d, i) => ({ id: `sorted:${s.id}:${i}`, url: d.host ? `https://${d.host}/` : undefined, fate: `dropped:sorting:${d.reason}` })))
  return [...kept, ...ruled, ...sorted].map(d => {
    const [kind, ...rest] = String(d.fate ?? '').split(':')
    return {
      traceId, spanId: hex(`${t.id}:${d.id}`, 16), parentSpanId: rootId, name: 'lead.decision', kind: 3, startTimeUnixNano: endNs, endTimeUnixNano: endNs,
      attributes: attrs({ 'dazl.host_hash': hostHash(d.url), 'dazl.decision': code(kind === 'verified' ? 'accepted' : kind === 'dropped' ? 'rejected' : kind) ?? 'unknown',
        'dazl.reason': rest.length ? code(rest.join(':')) ?? 'other' : 'unknown', 'dazl.trace_id': t.id, timing: 'unknown', 'service.name': SERVICE }),
      status: { code: 1 },
    }
  })
}

export function trajectSpans(row: TraceRow & { decisions?: readonly { url?: string; fate?: string }[] }, t: Trace): OtlpSpan[] {
  if (!t.synthetic && !t.redacted) throw new Error('trajectdb: refusing an unredacted trace of a real run')
  const traceId = traceIdOf(t.id), rootId = hex(`${t.id}:root`, 16)
  const startMs = Date.parse(t.started_at)
  if (!Number.isFinite(startMs)) throw new Error('trajectdb: trace has no start time')
  const ns = (ms: number) => ((BigInt(Math.round(startMs)) + BigInt(Math.max(0, Math.round(ms)))) * BigInt(1_000_000)).toString()
  const byId = new Map(t.spans.map(s => [s.id, s]))
  const steps: OtlpSpan[] = t.spans.map(s => ({
    traceId, spanId: hex(`${t.id}:${s.id}`, 16), parentSpanId: s.parent && byId.has(s.parent) ? hex(`${t.id}:${s.parent}`, 16) : rootId,
    name: s.kind === 'model_call' || s.kind === 'model' ? `model ${code(obj(s.input).stage) ?? s.name}` : s.name, kind: 3,
    startTimeUnixNano: ns(s.start_ms), endTimeUnixNano: ns(s.start_ms + s.duration_ms),
    attributes: attrs(stepFields(s)),
    status: s.error ? { code: 2, message: isPageReadSpan(s) ? pageReadFailure(s.error) ?? 'other' : errorCode(s.error) } : { code: 1 },
  }))
  const models = t.spans.filter(s => s.kind === 'model' || s.kind === 'model_call')
  const priced = models.filter(s => typeof s.cost_usd === 'number')
  const failed = t.spans.filter(s => s.error).length
  const endMs = Math.max(t.spans.reduce((a, s) => Math.max(a, s.start_ms + s.duration_ms), 0), row.created_at * 1000 - startMs)
  const request = t.input.request ?? ''
  const root: OtlpSpan = {
    traceId, spanId: rootId, name: t.path, kind: 1, startTimeUnixNano: ns(0), endTimeUnixNano: ns(endMs),
    attributes: attrs({
      'fi.trace.name': t.path, 'session.id': row.job_id, 'dazl.attempt': row.attempt, 'dazl.trace_id': t.id,
      'trajectdb.rollout_group_id': requestGroup(request),
      'deployment.environment': code(t.agent.label), 'service.version': t.agent.commit && /^[0-9a-f]{7,64}$/.test(t.agent.commit) ? t.agent.commit : undefined, 'dazl.outcome': code(t.output?.status),
      'dazl.leads': t.output ? t.output.leads.length : undefined, 'dazl.steps': t.spans.length,
      ...Object.fromEntries(Object.entries(searchScores(t)).map(([k, v]) => [`dazl.${k}`, v])),
      'dazl.cost_usd': priced.length ? priced.reduce((a, s) => a + (s.cost_usd as number), 0) : undefined, 'dazl.cost_complete': models.length ? priced.length === models.length : undefined,
      'dazl.capture_complete': (t.capture?.complete ?? true) && t.spans.length > 0, 'gen_ai.operation.name': 'invoke_agent', // no steps recorded = steps missing
    }),
    status: failed && !t.spans.some(s => !s.error) ? { code: 2, message: 'every_step_failed' } : t.output?.status === 'failed' || t.output?.status === 'threw' ? { code: 2, message: t.output.status } : { code: 1 },
  }
  return [root, ...steps, ...decisionSpans(t, row.decisions ?? [], root.endTimeUnixNano), ...readinessSpans(t, root.endTimeUnixNano)]
}

// The leads a search accepted: the ones it kept with no reason to review them, as decisionSpans calls them.
const accepted = (t: Trace) => (t.output?.leads ?? []).map((l, i) => ({ l, i })).filter(({ l }) => !l.review_reason)

// One row per accepted lead whose readiness the trace holds, a child of that lead's decision: codes and booleans only.
export function readinessSpans(t: Trace, endNs: string): OtlpSpan[] {
  const traceId = traceIdOf(t.id)
  return accepted(t).flatMap(({ l, i }) => {
    const r = l.readiness
    if (!r) return []
    return [{
      traceId, spanId: hex(`${t.id}:readiness:${i}`, 16), parentSpanId: hex(`${t.id}:kept:${i}`, 16), name: 'lead.readiness', kind: 3, startTimeUnixNano: endNs, endTimeUnixNano: endNs,
      attributes: attrs({ 'url.domain': host(l.source_url), 'dazl.ready': r.ready === true, 'dazl.route': code(r.route) ?? 'unknown',
        'dazl.has_date': r.has_date === true, 'dazl.named': r.named === true, 'dazl.reason': r.ready ? undefined : code(r.reason) ?? 'other', 'dazl.trace_id': t.id, 'service.name': SERVICE }),
      status: { code: 1 },
    }]
  })
}

// The loop's scores for one search (AGENTS.md, "The loop"). A score whose input the trace does not hold is 'unknown', never 0:
// leads dropped to fit the store, an accepted lead with no readiness (a trace stored before readiness was recorded), no steps
// recorded, or fewer than 30 accepted leads. Rates are of accepted leads; reachable means any route but none. minutes_to_30_leads
// runs from the start of the run attempt to the save of its 30th accepted lead.
export type Score = number | 'unknown'
export interface SearchScores { ready_count: Score; accepted_count: Score; named_person_rate: Score; reachable_rate: Score; minutes_to_30_leads: Score; failed_steps: Score }
const U = 'unknown' as const
export function searchScores(t: Trace): SearchScores {
  const leads = t.output && !t.capture?.leads_omitted ? accepted(t).map(({ l }) => l) : null
  const read = leads?.every(l => l.readiness) ? leads.map(l => l.readiness!) : null
  const rate = (has: (r: NonNullable<typeof read>[number]) => boolean): Score => read?.length ? Math.round(read.filter(has).length / read.length * 1000) / 1000 : U
  const saved = leads && leads.length >= 30 && leads.every(l => typeof l.saved_at === 'number') ? leads.map(l => l.saved_at as number).sort((a, b) => a - b)[29] * 1000 - Date.parse(t.started_at) : NaN
  return {
    ready_count: read ? read.filter(r => r.ready).length : U,
    accepted_count: leads ? leads.length : U,
    named_person_rate: rate(r => r.named),
    reachable_rate: rate(r => r.route !== 'none'),
    minutes_to_30_leads: Number.isFinite(saved) && saved >= 0 ? Math.round(saved / 6_000) / 10 : U,
    failed_steps: t.spans.length ? t.spans.filter(s => s.error).length : U,
  }
}

// One OTLP/JSON export request (POST /v1/traces) for these spans.
export function otlpBody(spans: OtlpSpan[]): unknown {
  return { resourceSpans: [{ resource: { attributes: attrs({ 'service.name': SERVICE }) }, scopeSpans: [{ scope: { name: 'dazl.scan_traces' }, spans }] }] }
}
