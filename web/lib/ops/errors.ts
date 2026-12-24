// Structured error capture (docs/PLATFORM.md step 6). One JSON line per error on stderr, plus an optional alert hook.
// Every emitted field is either built here (ts, fingerprint), scrubbed free text (message, stack frames, both bounded),
// or checked against the shape it must have, and replaced when it does not match:
//   source, method   - fixed sets
//   where            - a route template or worker name: [A-Za-z0-9_-./[]:] only, at most 128 chars
//   tenant           - a users.id: 32 lowercase hex characters (randomBytes(16), app/api/auth/signup, lib/auth-google.ts)
//   request_id       - the random UUIDv4 proxy.ts gave the request
//   ref              - a Stripe event id from a signature-verified webhook (evt_ + 24-64 base62, with a digit), or a
//                      scan_jobs.id (24 lowercase hex, randomBytes(12) in lib/scan/store.ts)
//   scan             - a failed scan's code, attempt and provider error class, each in its fixed shape (scanFields below)
//   error.name, cause.name - a class name ending in Error/Exception, or one of this app's own error classes, that the
//                            scrub leaves unchanged and that has no run of 4+ digits
// Never read: request bodies, headers, cookies, query strings. The scrub (emails, keys, tokens, IPs, phone numbers,
// DB URLs, URL queries) is a backstop for free text, not a licence: callers pass the error and the tenant id only.
import { alertDestinationProblem, alertRequest } from './alert-destination.ts'
import { createHash, randomUUID } from 'node:crypto'
import { appCodeFile, bundleFile } from './emitted.ts'

export interface ErrorContext {
  source: 'route' | 'render' | 'worker' | 'health' | 'process' | 'client'
  // route template ('/api/leads/[lead]/confirm') or worker name ('tick:replies'); never a concrete URL
  where: string
  method?: string
  tenantId?: string | null
  // a failed scan (lib/scan/failure-report.ts): its failure code, attempt number, provider error class and, when the provider answered, its HTTP status and error type word; each is dropped
  // unless it has its fixed shape (a lowercase code, a small whole number, a lowercase class word)
  scan?: { code: string; attempt: number; provider_error: string; provider_status?: number; provider_error_type?: string }
  // a Stripe event id (signature-verified webhook) or a scan job id; dropped unless it has one of those shapes
  ref?: string
  // the request id proxy.ts gave the request (lib/ops/request-log.ts): a random UUIDv4, dropped unless it has that shape
  requestId?: string | null
  react?: { componentStack: string[] }
}

export interface ErrorRecord {
  level: 'error'
  ts: string
  source: ErrorContext['source']
  where: string
  method?: string
  tenant: string | null
  ref?: string
  request_id?: string
  scan?: { code: string; attempt: number; provider_error: string; provider_status?: number; provider_error_type?: string }
  error: { name: string; message: string; stack: string[]; cause?: { name: string; message: string } }
  fingerprint: string
}

const REDACTIONS: [RegExp, string][] = [
  [/\b(?:postgres(?:ql)?|mysql|redis):\/\/[^\s'"]+/gi, '[db-url]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  [/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '[auth]'],
  // provider key shapes (Stripe sk_/rk_/whsec_, Anthropic/OpenAI sk-, Google AIza, GitHub ghp_...)
  [/\b(?:sk|rk|pk|whsec)_(?:live|test)?_?[A-Za-z0-9]{8,}\b/g, '[key]'],
  [/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})/g, '[key]'],
  // query strings and fragments carry tokens and emails (unsubscribe links, OAuth callbacks)
  [/(https?:\/\/[^\s?#'"]+)[?#][^\s'"]*/gi, '$1?[query]'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]'],
  [/(?:\+?\d[\d ().-]{8,}\d)/g, '[number]'],
  // session tokens, hashes, JWT segments: any long opaque run
  [/\b[A-Za-z0-9_-]{32,}\b/g, '[token]'],
]

export function scrub(s: string): string {
  let out = s
  for (const [re, to] of REDACTIONS) out = out.replace(re, to)
  return out.length > 500 ? out.slice(0, 500) + '…' : out
}

// This app's error classes whose names do not end in Error (grep 'extends Error').
const OWN_ERROR_NAMES = new Set(['CreditRefused', 'LeaseLost', 'LinkLost', 'RaceLost', 'ScanStopped', 'ScanTimedOut', 'SpendAccountingFailed', 'SpendRefused', 'VerifierError', 'VerifySlotRefused', 'StaleLeaseWrite', 'StatementFailedInTx', 'Timeout'])
// A class-shaped name is not safe by its shape alone (Account1234567890Error): it must also come through the scrub
// unchanged and carry no run of 4+ digits.
export function errorName(n: unknown): string {
  return typeof n === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(n) && (/(?:Error|Exception)$/.test(n) || OWN_ERROR_NAMES.has(n))
    && !/[0-9]{4}/.test(n) && scrub(n) === n ? n : '[unrecognized-name]'
}
const SOURCES = new Set(['route', 'render', 'worker', 'health', 'process', 'client'])
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
export const isTenantId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
// Stripe ids are evt_ + 24+ random base62 characters (digits included); the only caller passes the id of an event whose
// signature was verified, so the value came from Stripe, and the shape check is a second guard.
const isStripeEventId = (v: unknown): v is string => typeof v === 'string' && /^evt_(?=[A-Za-z]*[0-9])[A-Za-z0-9]{24,64}$/.test(v)
const isScanJobId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{24}$/.test(v)
export function whereName(w: unknown): string {
  const s = typeof w === 'string' ? w.split(/[?#]/)[0] : ''
  return /^[A-Za-z0-9_\-./[\]:]{1,128}$/.test(s) && scrub(s) === s ? s : '[unrecognized]'
}

function describe(e: unknown): { name: string; message: string; stack: string[] } {
  if (e instanceof Error) {
    // stack frames only (the first stack line repeats the message); at most 8, scrubbed
    const frames = (e.stack ?? '').split('\n').map(l => l.trim()).filter(l => l.startsWith('at ')).slice(0, 8).map(scrub)
    return { name: errorName(e.name), message: scrub(String(e.message ?? '')), stack: frames }
  }
  // a thrown non-Error (string, object): keep only its type, its contents may be anything
  return { name: typeof e, message: typeof e === 'string' ? scrub(e) : '[non-error thrown]', stack: [] }
}

// The scan fields of a failed-scan record: kept only when all three have their fixed shape, so no free text gets in.
function scanFields(s: ErrorContext['scan']): { code: string; attempt: number; provider_error: string; provider_status?: number; provider_error_type?: string } | null {
  if (!s || typeof s.code !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(s.code) || !Number.isSafeInteger(s.attempt) || s.attempt < 0 || s.attempt > 9999
    || typeof s.provider_error !== 'string' || !/^[a-z][a-z_]{0,31}$/.test(s.provider_error)) return null
  // GetFoolish/dazl-qa#48: the provider's HTTP status and its error type word (lib/llm/provider-refusal.ts: one of a fixed list), each
  // kept only in its fixed shape. Never the provider's message, a header or a key.
  const status = Number.isInteger(s.provider_status) && s.provider_status! >= 100 && s.provider_status! <= 599 ? s.provider_status : undefined
  const type = typeof s.provider_error_type === 'string' && /^[a-z][a-z_]{0,31}$/.test(s.provider_error_type) ? s.provider_error_type : undefined
  return { code: s.code, attempt: s.attempt, provider_error: s.provider_error, ...(status !== undefined ? { provider_status: status } : {}), ...(type !== undefined ? { provider_error_type: type } : {}) }
}

export function toRecord(e: unknown, ctx: ErrorContext, now = new Date()): ErrorRecord {
  const d = describe(e)
  const cause = e instanceof Error && e.cause !== undefined ? describe(e.cause) : undefined
  const where = whereName(ctx.where)
  const source = SOURCES.has(ctx.source) ? ctx.source : 'process'
  const fingerprint = createHash('sha256').update([source, where, d.name, d.stack[0] ?? d.message].join('|')).digest('hex').slice(0, 16)
  return {
    level: 'error', ts: now.toISOString(), source, where, ...(ctx.method && METHODS.has(ctx.method) ? { method: ctx.method } : {}),
    tenant: isTenantId(ctx.tenantId) ? ctx.tenantId : null,
    ...(isStripeEventId(ctx.ref) || isScanJobId(ctx.ref) ? { ref: ctx.ref } : {}),
    ...(typeof ctx.requestId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ctx.requestId) ? { request_id: ctx.requestId } : {}),
    ...(scanFields(ctx.scan) ? { scan: scanFields(ctx.scan)! } : {}),
    error: { ...d, ...(cause ? { cause: { name: cause.name, message: cause.message } } : {}) },
    fingerprint,
  }
}

// Keep React diagnostics out of the serialized record and the non-Sentry alert.
const sentryReact = new WeakMap<ErrorRecord, { componentStack: string[] }>()

export type ErrorSink = (r: ErrorRecord) => void
const stderrSink: ErrorSink = r => { process.stderr.write(JSON.stringify(r) + '\n') }
let sinks: ErrorSink[] = [stderrSink]

// Tests replace the sinks; returns a restore function.
export function setErrorSinks(s: ErrorSink[]): () => void {
  const prev = sinks
  sinks = s
  return () => { sinks = prev }
}

// Never throws: error capture must not turn a handled error into a crash.
export function captureError(e: unknown, ctx: ErrorContext): ErrorRecord | null {
  let r: ErrorRecord
  try { r = toRecord(e, ctx) } catch { return null }
  if (r.source === 'client' && ctx.react) {
    const componentStack = ctx.react.componentStack.filter(name => scrub(name) === name && !/[0-9]{4}/.test(name))
    if (componentStack.length) sentryReact.set(r, { componentStack })
  }
  for (const s of sinks) { try { s(r) } catch { /* a broken sink never breaks the caller */ } }
  for (const h of alertHooks()) { try { h(r) } catch { /* same */ } }
  return r
}

// What leaves the server (the alert webhook and Sentry) is an ALLOWLIST, not the scrubbed record: the scrub above is
// pattern-based and cannot recognise every name, secret or note, so no free text is sent at all. Allowed:
//   error type  - a built-in error class or one of this app's own error classes (APP_ERROR_CLASSES), else 'Error'
//   frames      - file, line and column of up to 8 stack frames; no function names. A file is kept only when this
//                 build has it (lib/ops/emitted.ts): a server file under the app root, sent relative to it, a Node
//                 built-in, or a /_next/static/ bundle this build emitted. Any other frame is dropped
//   where, source, method, request_id, fingerprint - already fixed-shape in the record (see the top of this file)
//   environment, release - from the deployment's own settings
// Never sent: the error and cause messages, the tenant (user), ref, request bodies, headers, cookies, query strings or
// any other context. There is no Sentry SDK, so there are no breadcrumbs, default PII or request data to turn off: the
// event is built field by field below. The full scrubbed record stays in the server's own log (stderr).
const BUILTIN_ERRORS = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'AbortError', 'TimeoutError', 'DOMException', 'ChunkLoadError'])
// This app's error classes (test/ops-sentry.test.ts fails when a class extending an Error in lib/ or app/ is missing).
export const APP_ERROR_CLASSES: ReadonlySet<string> = new Set(['AdmissionRefused', 'HandoffRefused', 'SessionCheckTimeout', 'OptionalAngleNoRoom', 'CopyRefused', 'CopyVerifyError', 'CreditRefused', 'DiscoverySaveFailed', 'DraftCopyError', 'EnrichError', 'WorkspaceDeletionBlocked', 'FixtureError', 'GmailError', 'GmailSendError', 'GmailUnconfirmedSend', 'InboxFixtureError', 'InboxQueryError', 'JobFeedError', 'LeadEngineError', 'LeadEngineFailure', 'LeadRelockNeeded', 'RealCheckNotRead', 'MicrosoftSignInError', 'SignInRefused', 'SmtpVerifyError',
  'LeaseLost', 'LinkLost', 'MemberError', 'MemoryError', 'OutreachError', 'PlayResearchError', 'ProviderError', 'RaceLost', 'ScanFailedError', 'ScanStopped', 'ScanTimedOut', 'SequenceError', 'SourceReviewError', 'SpendAccountingFailed', 'SpendRefused', 'VerifierError', 'VerifySlotRefused',

  'StaleLeaseWrite', 'StatementFailedInTx', 'Timeout', 'WebsiteApprovalStale',
  // Transport, response decoding and database budget failures. Do not forward their messages.
  'HttpError', 'UnexpectedResponse', 'PgBudgetError',
  // lib/search/hermes-search.ts: the Hermes gateway refused a buyer-search completion (its status and error word only).
  'CompletionRejected',
  // lib/workers (runtime workers): a refused catalog or lifecycle change; a reviewed handler past its timeout.
  'WorkerError', 'HandlerTimeout',
  // lib/scan/feedback.ts (#385): a lead verdict that cannot be recorded as asked; a feedback store that cannot be read.
  'FeedbackError', 'FeedbackUnreadable',
  // lib/evals (docs/design/agent-evals.md): a malformed World or case file. Offline eval tooling only.
  'WorldError', 'CaseError', 'JudgeCorpusError',
  // lib/benchmark/runner.ts (#397): a batch that cannot run as asked (no preset budget, mixed origins). Offline benchmark tooling only.
  'BenchmarkRunError',
  // lib/benchmark/superiority.ts (#398): an analysis refused (plan changed after registration, stop rule, mixed origins).
  'PreregError',
  // lib/ops/client-errors.ts (#312): the wrapper for a browser report. Its runtime name is always replaced by an
  // allowlisted built-in type before capture, so this class name itself is never what is sent.
  'ClientReport',
  // lib/crm/index.ts (#365): a CRM push that failed (nothing created) or has an unknown outcome
  'CrmPushError',
  // lib/email/smtp-connect.ts (#2122): an SMTP send that was refused (sign-in, envelope), could not start, or has an unknown outcome
  'SmtpDeliveryError',
  // lib/email/imap-client.ts (#2122): the incoming mail server could not be read, as one of four fixed reasons
  'ImapError',
  // lib/tenant/lifecycle.ts (#359/#455): a refused ledger re-application during tenant deletion
  'TombstoneReapplyError',
  // lib/evals/judge-validation-run.ts (#396): the real-model judge validation run stopped (cap, failure, refusal limit)
  'RunStopped',
  // lib/evals/semantic-judge.ts (#782): the private marker for a judge call that outlived its own timer. Offline judge orchestration only.
  'JudgeTimeout'])
export const outboundType = (name: string): string => BUILTIN_ERRORS.has(name) || APP_ERROR_CLASSES.has(name) ? name : 'Error'
export interface OutboundFrame { filename: string; lineno: number; colno: number }
// A frame's file only when it is this build's own code (lib/ops/emitted.ts): a server file that exists under the app
// root (sent relative to it), a Node built-in, or a /_next/static/ bundle this build emitted. Other frames are dropped.
function outboundFile(f: string, root?: string): string | null {
  if (/^https?:\/\//.test(f)) { try { return bundleFile(new URL(f).pathname, root) } catch { return null } }
  if (f.startsWith('/_next/static/')) return bundleFile(f, root)
  return appCodeFile(f, root)
}
export function outboundFrames(stack: string[], root?: string): OutboundFrame[] {
  const out: OutboundFrame[] = []
  for (const line of stack.slice(0, 8)) {
    // the location is the last "(file:line:col)" or the bare "file:line:col" after "at "
    const m = /(?:\(|^at (?:async )?)([^()\s]+):(\d{1,7}):(\d{1,7})\)?$/.exec(line.trim())
    const file = m ? outboundFile(m[1].split(/[?#]/)[0], root) : null
    if (m && file) out.push({ filename: file, lineno: Number(m[2]), colno: Number(m[3]) })
  }
  return out
}
// root: the app root that frame files are checked against (default: the working directory; tests pass their own)
export interface Deployment { environment: string; release?: string; root?: string }
// environment: SENTRY_ENVIRONMENT when it is a plain word, else 'staging' when DAZL_ENV=staging, else 'production'
export function deployment(env: Record<string, string | undefined> = process.env): Deployment {
  const named = env.SENTRY_ENVIRONMENT && /^[a-z0-9_-]{1,32}$/.test(env.SENTRY_ENVIRONMENT) ? env.SENTRY_ENVIRONMENT : null
  const release = env.DAZL_COMMIT_SHA && /^[0-9a-f]{7,40}$/.test(env.DAZL_COMMIT_SHA) ? env.DAZL_COMMIT_SHA : undefined
  return { environment: named ?? (env.DAZL_ENV === 'staging' ? 'staging' : 'production'), ...(release ? { release } : {}) }
}
// The alert webhook's body: the same allowlist.
export function outboundRecord(r: ErrorRecord, d: Deployment) {
  return {
    level: r.level, ts: r.ts, source: r.source, where: r.where, ...(r.method ? { method: r.method } : {}), ...(r.request_id ? { request_id: r.request_id } : {}),
    error: { type: outboundType(r.error.name), frames: outboundFrames(r.error.stack, d.root) }, fingerprint: r.fingerprint,
    environment: d.environment, ...(d.release ? { release: d.release } : {}),
  }
}

// Alert hooks have a per-fingerprint limit and a global cap per window. Sentry can also send one report with a
// validated component stack for that fingerprint in the same window. Fire and forget, with a timeout. A send the destination refuses (not 2xx) or that cannot
// reach it is said in one plain stderr line (alertNote: never through captureError, which would loop; never the URL, token
// or DSN, only the HTTP status or "timeout" / "network"), at most once per throttled send (#1088). Each sends the scrubbed
// record allowlist. Sentry also receives validated React diagnostics when available.
type AlertSinkName = 'alert' | 'sentry'
export function alertNote(fields: { type: 'alert_destination'; sink: AlertSinkName; problem: string } | { type: 'alert_delivery'; sink: AlertSinkName; status?: number; reason?: 'timeout' | 'network' }): void {
  try { process.stderr.write(JSON.stringify({ level: 'warn', ts: new Date().toISOString(), ok: false, ...fields }) + '\n') } catch { /* logging never breaks the caller */ }
}
const failureReason = (e: unknown): 'timeout' | 'network' => (e instanceof Error || (typeof e === 'object' && e !== null)) && ['TimeoutError', 'AbortError'].includes((e as { name?: string }).name ?? '') ? 'timeout' : 'network'
export interface AlertOptions { url?: string; fetchImpl?: typeof fetch; windowMs?: number; maxPerWindow?: number; timeoutMs?: number; clock?: () => number; deployment?: Deployment }

function throttled(o: AlertOptions, sink: AlertSinkName, send: (r: ErrorRecord, f: typeof fetch, signal: AbortSignal) => Promise<unknown>): ErrorSink {
  const windowMs = o.windowMs ?? 10 * 60_000, max = o.maxPerWindow ?? 20, clock = o.clock ?? Date.now
  const lastSent = new Map<string, number>()
  let windowStart = 0, sentInWindow = 0
  return r => {
    const now = clock()
    if (now - windowStart >= windowMs) { windowStart = now; sentInWindow = 0 }
    const key = sink === 'sentry' && sentryReact.has(r) ? r.fingerprint + ':with-react' : r.fingerprint
    const last = lastSent.get(key)
    if (last !== undefined && now - last < windowMs) return
    if (sentInWindow >= max) return
    lastSent.set(key, now)
    sentInWindow++
    if (lastSent.size > 1000) lastSent.delete(lastSent.keys().next().value!)
    const f = o.fetchImpl ?? fetch
    void Promise.resolve().then(() => send(r, f, AbortSignal.timeout(o.timeoutMs ?? 3000))).then(
      res => { const st = (res as { ok?: unknown; status?: unknown } | null)?.status; if ((res as { ok?: unknown } | null)?.ok === false && typeof st === 'number') alertNote({ type: 'alert_delivery', sink, status: st }) },
      e => alertNote({ type: 'alert_delivery', sink, reason: failureReason(e) })).catch(() => {})
  }
}

// OPS_ALERT_WEBHOOK_URL (https only): POST the allowlisted record (outboundRecord) as JSON plus a `text` summary; a Telegram
// bot URL gets { chat_id, text } instead (lib/ops/alert-destination.ts).
export function makeAlertHook(o: AlertOptions): ErrorSink {
  const url = o.url
  if (!url || !/^https:\/\//.test(url)) return () => {}
  const d = o.deployment ?? deployment()
  if (alertRequest(url, {}, 'x') === null) return () => {}   // a Telegram URL with no chat_id: every send would be rejected
  return throttled(o, 'alert', (r, f, signal) => {
    const rec = outboundRecord(r, d), req = alertRequest(url, rec, alertText(rec))!
    return f(req.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.body, signal })
  })
}
// The record as one readable block (what a Telegram chat or a Slack channel shows): the same allowlisted fields, nothing more.
export function alertText(rec: ReturnType<typeof outboundRecord>): string {
  const top = rec.error.frames[0]
  return [`dazl ${rec.environment} error: ${rec.error.type} in ${rec.source} ${rec.where}${rec.method ? ` (${rec.method})` : ''}`,
    top ? `at ${top.filename}:${top.lineno}` : null, rec.release ? `release ${rec.release.slice(0, 8)}` : null,
    `fingerprint ${rec.fingerprint}${rec.request_id ? `, request ${rec.request_id}` : ''}`, rec.ts].filter(Boolean).join('\n')
}

// SENTRY_DSN (https only): the record as a Sentry event, in an envelope POSTed to the DSN's project. Any service that
// takes Sentry's ingestion protocol works (Sentry, GlitchTip, a self-hosted relay); no SDK is loaded. Without a DSN, or
// with one that does not parse, nothing is sent.
export interface SentryDsn { endpoint: string; publicKey: string; dsn: string }
export function parseSentryDsn(dsn: string | undefined): SentryDsn | null {
  if (!dsn) return null
  let u: URL
  try { u = new URL(dsn) } catch { return null }
  const parts = u.pathname.split('/').filter(Boolean)
  const project = parts.pop()
  if (u.protocol !== 'https:' || !u.username || !project || !/^\d+$/.test(project)) return null
  const prefix = parts.length ? `/${parts.join('/')}` : ''
  return { endpoint: `https://${u.host}${prefix}/api/${project}/envelope/`, publicKey: decodeURIComponent(u.username), dsn: `https://${u.username}@${u.host}${prefix}/${project}` }
}

// One Sentry event per record, built from the allowlist and the Sentry-only React context. Grouping uses the record's own fingerprint.
export function toSentryEnvelope(r: ErrorRecord, d: SentryDsn, dep: Deployment = deployment(), sentAt = new Date()): string {
  const eventId = randomUUID().replace(/-/g, '')
  const tags: Record<string, string> = { source: r.source, where: r.where }
  if (r.method) tags.method = r.method
  if (r.request_id) tags.request_id = r.request_id
  const frames = outboundFrames(r.error.stack, dep.root)
  const react = sentryReact.get(r)
  const event = {
    event_id: eventId, timestamp: Date.parse(r.ts) / 1000, platform: 'node', level: 'error', logger: r.source, transaction: r.where,
    fingerprint: [r.fingerprint], tags, environment: dep.environment, ...(dep.release ? { release: dep.release } : {}),
    ...(react ? { contexts: { react } } : {}),
    // Sentry lists frames oldest first; a stack trace lists the newest first
    exception: { values: [{ type: outboundType(r.error.name), ...(frames.length ? { stacktrace: { frames: [...frames].reverse() } } : {}) }] },
  }
  return [JSON.stringify({ event_id: eventId, sent_at: sentAt.toISOString(), dsn: d.dsn }), JSON.stringify({ type: 'event' }), JSON.stringify(event)].join('\n')
}

export function makeSentryHook(o: Omit<AlertOptions, 'url'> & { dsn?: string }): ErrorSink {
  const d = parseSentryDsn(o.dsn)
  if (!d) return () => {}
  const dep = o.deployment ?? deployment()
  const auth = `Sentry sentry_version=7, sentry_key=${d.publicKey}, sentry_client=dazl-ops/1.0`
  return throttled(o, 'sentry', (r, f, signal) => f(d.endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': auth },
    body: toSentryEnvelope(r, d, dep), signal,
  }))
}

let hook: { key: string; sinks: ErrorSink[] } | null = null
function alertHooks(): ErrorSink[] {
  const e = process.env
  const key = [e.OPS_ALERT_WEBHOOK_URL, e.SENTRY_DSN, e.SENTRY_ENVIRONMENT, e.DAZL_ENV, e.DAZL_COMMIT_SHA].join('\n')
  if (!hook || hook.key !== key) {
    const dep = deployment(e)
    hook = { key, sinks: [makeAlertHook({ url: e.OPS_ALERT_WEBHOOK_URL, deployment: dep }), makeSentryHook({ dsn: e.SENTRY_DSN, deployment: dep })] }
    // #1088: a destination that is SET but cannot be used sends nothing; say so once per configuration (an unset one is the
    // operator's choice and stays quiet). The problem text never contains the URL, token or DSN.
    const alertProblem = e.OPS_ALERT_WEBHOOK_URL ? alertDestinationProblem(e.OPS_ALERT_WEBHOOK_URL) : null
    if (alertProblem) alertNote({ type: 'alert_destination', sink: 'alert', problem: alertProblem })
    if (e.SENTRY_DSN && !parseSentryDsn(e.SENTRY_DSN)) alertNote({ type: 'alert_destination', sink: 'sentry', problem: 'SENTRY_DSN is not an https DSN of the form https://<key>@<host>/<project number>' })
  }
  return hook.sinks
}
