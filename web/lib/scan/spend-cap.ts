import { searchCapByUser } from './search-cap.ts'
import { qaClaudeOnlyTransport } from './qa-provider-policy.ts'
import { scanSpendSchemaSql } from './spend-schema.ts'
import { DISCOVERY_MODEL_REASON, SUBSCRIPTION_MODEL_REASON } from './job-cost.ts'
import { INTERRUPTED_MODEL_HOLD_REASON } from './free-orphans.ts'
import type { ScanAttempt } from './lifecycle-sql.ts'
// Hard per-scan spend cap (#377 / #533 closure blocker 1). Every paid provider call a scan can make reserves its
// worst-case cost against the scan's own durable ledger row BEFORE the request is sent, and is refused (nothing is
// sent) when the reservation would pass the scan's cap. The cap is the owner's CAD 5 per paid scan.
//
// Where it is enforced: at the transport of each paid provider, right before its fetch (lib/llm/provider.ts model
// completions, lib/search/tinyfish.ts search and fetch, lib/enrich/apollo.ts and pdl.ts, lib/scan/fetch-page.ts
// renderViaService). The scan runner (lib/scan/runner.ts runJobUntraced) opens the scan's context around the whole run,
// post-finish enrichment included, so every one of those calls made for the scan finds it. Outside a scan (replies,
// drafts, SEO, previews) there is no scan context and the transport is unchanged: those paths keep their own guards
// (docs/spend-safety.md). test/scan-spend-cap-paths.test.ts fails when a new paid host or transport is added
// without this gate.
//
// The durable record, in the style of #626's one-run claim:
//   - the ledger row is the scan job row itself (scan_jobs.spend_cap_usd / spend_cap_reserved_usd /
//     spend_cap_refusals), so every attempt, retry, restart, worker and instance of the scan draws on one row;
//   - one transaction raises spend_cap_reserved_usd only WHERE the new total still fits the cap, for this job id AND
//     its tenant AND the attempt that owns it, and writes the call's own row (scan_spend_calls, status 'reserved').
//     On Postgres the UPDATE takes the row lock and re-checks the condition against the committed value; on SQLite
//     the Db layer's transaction is IMMEDIATE (one writer). Two workers on the same scan can never pass the cap
//     together;
//   - a refusal is recorded in the same transaction (a 'refused' call row with its reason, and the job's refusal
//     count), then thrown as SpendRefused before any request;
//   - after the call, settle moves the reservation to the charge (status 'settled'), once. A verified subscription answer
//     charges zero even when priced at list rates elsewhere. A failed or unreadable call keeps its worst case ('kept').
//     A crash between reserve and settle leaves the row 'reserved' at its worst case, forever: never released.
//
// The cap: DAZL_SCAN_CAP_CAD (default CAD 5; hard ceiling CAD 187.50, a higher value is clamped to it, so no setting
// can pass the ceiling) divided by DAZL_SCAN_CAP_FX_CAD_PER_USD (default and floor 1.50 CAD per USD, an all-in rate that
// includes card FX fees, chosen above every Bank of Canada daily rate since 2000; a lower value is clamped up, so no
// setting can raise the USD cap that way either). Hard ceiling: CAD 187.50 / 1.50 = USD 125; the column's CHECK holds the
// same bound in the store. A request's own run_budget.max_usd can only lower it. A malformed setting refuses every paid call of the
// scan (recorded). Prices are in USD because every vendor bills in USD.
//
// Prices (worst case per call, before the call). Defaults are public list prices; each is env-overridable:
//   - model completions: the prompt's UTF-8 bytes + INPUT_MARGIN_TOKENS as input tokens and the call's max_tokens as
//     output, at the listed price of the REQUESTED model (SCAN_MODEL_PRICES_USD_PER_M below). Never the token
//     counter's estimate. A model with no listed price is refused. dazl sends no cache_control, so no cache-write
//     surcharge can apply (asserted by the paths test). The served model's price and usage estimate a metered charge;
//     no usable price or usage keeps the worst case. Subscription transports verify whether that estimate is a charge;
//   - TinyFish search / fetch: DAZL_SCAN_PRICE_TINYFISH_SEARCH_USD / _FETCH_USD (per search / per URL; else the
//     trial's DAZL_TRIAL_TINYFISH_*_USD). Unset: USD 0, but only while dazl's own global daily caps
//     (TINYFISH_GLOBAL_SEARCH_DAILY, TINYFISH_GLOBAL_FETCH_DAILY) stay inside TinyFish's documented free allowance
//     (12,000 searches and 1,000 URLs per UTC day, docs.tinyfish.ai/search-api and /fetch-api, "Billing"); a cap set
//     above it makes the price unknown, and the call is refused;
//   - Apollo: DAZL_SCAN_PRICE_APOLLO_ORG_USD and DAZL_SCAN_PRICE_APOLLO_PEOPLE_USD, default USD 0.20 per request each:
//     one credit at Apollo's published add-on credit price (USD 0.20, apollo.io/pricing). docs.apollo.io/docs/api-pricing
//     lists organization enrichment at 1 credit and does not list the people API search (0 credits), but legacy plans
//     can differ (lib/enrich/index.ts heldCostText), so the people search is priced at one credit too;
//   - PDL: DAZL_SCAN_PRICE_PDL_PROFILE_USD, default USD 0.28 per profile (the published Pro tier-1 monthly price,
//     peopledatalabs.com/pricing/person), reserved for the full size asked for and settled to the profiles returned
//     (PDL bills per profile returned; a 404 "no match" is not billed, docs.peopledatalabs.com "How Credits Work");
//   - Clay: DAZL_SCAN_PRICE_CLAY_USD, default USD 0.25 per person looked up (lib/people/clay.ts). Clay bills its own credits and its
//     API reports no charge per item; its Launch plan was USD 185 for 2,500 credits, and top-ups cost 50% more (university.clay.com,
//     plans and billing, read 2026-12-25), so the default allows about two top-up credits a person. Set it to the routine's real cost;
//     a person Clay answered about is settled at the reserved price, and one refused before the run started at 0;
//   - the rendering service: DAZL_SCAN_PRICE_RENDER_USD, default USD 0.01 per render (Browserless cloud bills 1 unit
//     per started 30 s at USD 0.0020 per overage unit, browserless.io/pricing; a render is cut at 35 s, so 2 units, and
//     the default allows 5). A self-hosted renderer can set 0.
//   A setting that is not a plain decimal refuses the call (recorded), never falls back to the default.
import type Database from 'better-sqlite3'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { asDb, type DbLike, type Tx, type TxBody } from '../db/client.ts'
import { CACHE_READ_FACTOR, CACHE_WRITE_FACTOR, INPUT_MARGIN_TOKENS, PRICES_USD_PER_M, releaseFailure, reserveAllUsd, type SpendGuard, SpendRefused } from '../llm/spend-guard.ts'
import type { CompletionUsage } from '../llm/provider.ts'
import { captureError } from '../ops/errors.ts'
import { accountLimits, ownerLimits, OWNER_POOL_LIMIT_REASON, poolWindowsFull, releasePoolWindows, reservePoolWindows, settlePoolWindows, type PoolLimits } from '../llm/spend-pool.ts'

type Env = Record<string, string | undefined>

// The ceiling no setting can pass: one search may be held to at most US$125 (CAD 187.50 at the 1.50 floor). A search the
// account pays for may spend 80% of its cap (lib/scan/runner.ts), so the ceiling allows at most US$100 a search.
// DAZL_SCAN_CAP_CAD sets the cap under that ceiling (CAD 46.875 is US$31.25, which is US$25 a search); unset, it is CAD 5.
export const HARD_CAP_CAD = 187.5
export const DEFAULT_CAP_CAD = 5
export const MIN_FX_CAD_PER_USD = 1.5
export const HARD_CAP_USD = HARD_CAP_CAD / MIN_FX_CAD_PER_USD
// The bound the store's CHECK holds spend_cap_usd to (HARD_CAP_USD).
export const STORE_CAP_BOUND_USD = 125
// The bounds older databases were created with; migrateScanSpendCap widens either in place.
const OLD_STORE_CAP_BOUNDS_USD = ['3.3334', '12.5']
// Rounding guard: amounts are doubles; a reservation that fits to within a nano-dollar fits.
const EPS = 1e-9
// A plain decimal: digits, an optional fraction. No sign, exponent, hex, spaces, commas or unicode digits.
const DECIMAL = /^\d{1,6}(?:\.\d{1,9})?$/

export type CapConfig = { ok: true; capCad: number; fxCadPerUsd: number; capUsd: number } | { ok: false; reason: 'cap_config_invalid' }
export function scanCapConfig(env: Env = process.env): CapConfig {
  const num = (raw: string | undefined, dflt: number): number | null => {
    if (raw === undefined || raw === '') return dflt
    if (typeof raw !== 'string' || !DECIMAL.test(raw)) return null
    const v = Number(raw)
    return Number.isFinite(v) && v > 0 ? v : null
  }
  const cad = num(env.DAZL_SCAN_CAP_CAD, DEFAULT_CAP_CAD)
  const fx = num(env.DAZL_SCAN_CAP_FX_CAD_PER_USD, MIN_FX_CAD_PER_USD)
  if (cad === null || fx === null) return { ok: false, reason: 'cap_config_invalid' }
  const capCad = Math.min(cad, HARD_CAP_CAD), fxCadPerUsd = Math.max(fx, MIN_FX_CAD_PER_USD)
  return { ok: true, capCad, fxCadPerUsd, capUsd: Math.min(capCad / fxCadPerUsd, HARD_CAP_USD) }
}

export type SpendKind = 'llm.anthropic' | 'llm.anthropic.web_search' | 'llm.openai' | 'tinyfish.search' | 'tinyfish.fetch' | 'apollo.org' | 'apollo.people' | 'pdl.people' | 'clay.lookup' | 'render'
export const SPEND_KINDS: readonly SpendKind[] = ['llm.anthropic', 'llm.anthropic.web_search', 'llm.openai', 'tinyfish.search', 'tinyfish.fetch', 'apollo.org', 'apollo.people', 'pdl.people', 'clay.lookup', 'render']

// TinyFish's documented free allowance per UTC day (see the header).
export const TINYFISH_FREE_SEARCHES_PER_DAY = 12_000
export const TINYFISH_FREE_URLS_PER_DAY = 1_000
const UNIT_PRICE_ENV: Record<Exclude<SpendKind, 'llm.anthropic' | 'llm.anthropic.web_search' | 'llm.openai'>, string[]> = {
  'tinyfish.search': ['DAZL_SCAN_PRICE_TINYFISH_SEARCH_USD', 'DAZL_TRIAL_TINYFISH_SEARCH_USD'],
  'tinyfish.fetch': ['DAZL_SCAN_PRICE_TINYFISH_FETCH_USD', 'DAZL_TRIAL_TINYFISH_FETCH_USD'],
  'apollo.org': ['DAZL_SCAN_PRICE_APOLLO_ORG_USD'],
  'apollo.people': ['DAZL_SCAN_PRICE_APOLLO_PEOPLE_USD'],
  'pdl.people': ['DAZL_SCAN_PRICE_PDL_PROFILE_USD'],
  'clay.lookup': ['DAZL_SCAN_PRICE_CLAY_USD'],
  render: ['DAZL_SCAN_PRICE_RENDER_USD'],
}
// The documented list-price defaults (see the header). TinyFish has none: it is free inside its allowance, else unknown.
export const DEFAULT_UNIT_USD: Partial<Record<keyof typeof UNIT_PRICE_ENV, number>> = {
  'apollo.org': 0.2,
  'apollo.people': 0.2,
  'pdl.people': 0.28,
  'clay.lookup': 0.25,
  render: 0.01,
}
// Listed USD per million tokens for every model the scan path requests by default (lib/llm/provider.ts configuredModel):
// the shared table (lib/llm/spend-guard.ts PRICES_USD_PER_M, which the other run guards read and which this change
// leaves as it is) plus gpt-4.1, priced at OpenAI's Priority processing rate (USD 3.50 in / 14.00 out per 1M,
// openai.com/api-priority-processing; Standard is 2.00 / 8.00, platform.openai.com/docs/pricing) because dazl sends
// no service_tier and a project's default tier can be Priority. claude-sonnet-4-5 is USD 3 / 15: dazl sends no
// long-context beta header, so a request cannot reach the >200K-token rate. Any other model is refused.
export const SCAN_MODEL_PRICES_USD_PER_M: Readonly<Record<string, { in: number; out: number }>> = Object.freeze({
  ...PRICES_USD_PER_M,
  'gpt-4.1': { in: 3.5, out: 14 },
})
// A served model id with a release date (claude-sonnet-4-5-20250929, gpt-4.1-2025-04-14) is priced as its listed alias.
export function scanModelPrice(model: string | null | undefined): { in: number; out: number } | null {
  if (typeof model !== 'string' || !model) return null
  const own = (k: string) => (Object.prototype.hasOwnProperty.call(SCAN_MODEL_PRICES_USD_PER_M, k) ? SCAN_MODEL_PRICES_USD_PER_M[k] : null)
  return own(model) ?? own(model.replace(/-\d{8}$/, '')) ?? own(model.replace(/-\d{4}-\d{2}-\d{2}$/, ''))
}
// What `units` of a fixed-price call cost in USD. Throws SpendRefused('price_unknown' | 'price_invalid') when no
// price can be stated; the reservation records that refusal.
export function unitCostUsd(kind: keyof typeof UNIT_PRICE_ENV, units: number, env: Env = process.env): number {
  if (!(Number.isInteger(units) && units >= 1 && units <= 1000)) throw new SpendRefused('units_invalid')
  for (const name of UNIT_PRICE_ENV[kind]) {
    const raw = env[name]
    if (raw === undefined || raw === '') continue
    if (typeof raw !== 'string' || !DECIMAL.test(raw)) throw new SpendRefused('price_invalid')
    const p = Number(raw)
    if (!(Number.isFinite(p) && p >= 0)) throw new SpendRefused('price_invalid')
    return p * units
  }
  const dflt = DEFAULT_UNIT_USD[kind]
  if (dflt !== undefined) return dflt * units
  if (kind === 'tinyfish.search' || kind === 'tinyfish.fetch') {
    // Free only while dazl's own global caps keep every call inside the free allowance (lib/search/tinyfish.ts limits).
    const cap = (name: string, dflt: number) => { const v = Number(env[name]); return Number.isFinite(v) && v > 0 ? Math.floor(v) : dflt }
    const inside = kind === 'tinyfish.search'
      ? cap('TINYFISH_GLOBAL_SEARCH_DAILY', 3000) <= TINYFISH_FREE_SEARCHES_PER_DAY
      : cap('TINYFISH_GLOBAL_FETCH_DAILY', 400) <= TINYFISH_FREE_URLS_PER_DAY
    if (inside) return 0
  }
  throw new SpendRefused('price_unknown')
}
// The trial guard can price work the transport cap counts as free. Save that distinct debit on the trial booking,
// including prepaid searches, before the caller is allowed to dispatch. A priced transport keeps using the cap ledger.
export async function chargeTrialTinyfish(db: DbLike, job: ScanAttempt, guards: SpendGuard[], kind: 'search' | 'fetch', units: number, price: number, env: Env = process.env): Promise<void> {
  const usd = units * price
  await reserveAllUsd(guards, usd)
  if (!usd) return
  let capPrice: number
  try { capPrice = unitCostUsd(`tinyfish.${kind}`, 1, env) } catch (error) {
    if (!(error instanceof SpendRefused)) throw error
    return // The transport records its own price refusal before dispatch.
  }
  if (capPrice !== 0) return
  await asDb(db).run(`UPDATE trial_reservations SET spent_usd = COALESCE(spent_usd, 0) + ?
    WHERE tenant_id = ? AND job_id = ? AND kind = 'scan'
      AND EXISTS (SELECT 1 FROM scan_jobs WHERE id = ? AND user_id = ? AND attempts = ? AND status = 'running' AND funded_by = 'trial')`,
    [usd, job.user_id, job.id, job.id, job.user_id, job.attempts])
}
// A model completion's worst case (see the header): the requested model's listed price, prompt bytes as input.
export function modelCostUsd(model: string | undefined, prompt: string, maxTokens: number): number {
  if (typeof prompt !== 'string') throw new SpendRefused('cost_invalid')
  if (!(Number.isInteger(maxTokens) && maxTokens >= 1 && maxTokens <= 200_000)) throw new SpendRefused('cost_invalid')
  const p = scanModelPrice(model)
  if (!p) throw new SpendRefused('model_unpriced')
  return ((Buffer.byteLength(prompt, 'utf8') + INPUT_MARGIN_TOKENS) * p.in + maxTokens * p.out) / 1e6
}
// What a finished completion cost, from what the vendor reported for the SERVED model (input, output, cache reads at
// CACHE_READ_FACTOR and cache writes at CACHE_WRITE_FACTOR, as lib/llm/spend-guard.ts completionCost). null when it
// cannot be stated (no usage, an unpriced or missing served model, a missing or invalid count): the worst case stands.
export function servedCostUsd(servedModel: string | null | undefined, usage: CompletionUsage | undefined): number | null {
  const p = scanModelPrice(servedModel)
  if (!p || !usage || typeof usage !== 'object') return null
  const ok = (v: unknown, required: boolean) => (v === undefined ? !required : typeof v === 'number' && Number.isFinite(v) && v >= 0)
  if (!ok(usage.input_tokens, true) || !ok(usage.output_tokens, true) || !ok(usage.cache_creation_input_tokens, false) || !ok(usage.cache_read_input_tokens, false)) return null
  return (usage.input_tokens! * p.in + usage.output_tokens! * p.out + (usage.cache_creation_input_tokens ?? 0) * p.in * CACHE_WRITE_FACTOR + (usage.cache_read_input_tokens ?? 0) * p.in * CACHE_READ_FACTOR) / 1e6
}

// A readable model answer cannot be priced from two placeholder zero counters. Positive cache usage can price it too.
export function subscriptionEstimateUsd(model: string | null | undefined, usage: CompletionUsage | undefined): number | null {
  const usd = servedCostUsd(model, usage)
  return usd !== null && Number.isFinite(usd) && usd > 0 ? usd : null
}

export interface ScanSpendCtx {
  db: DbLike
  jobId: string
  tenantId: string
  attempt: number
  cap: CapConfig
  // The request's own run_budget.max_usd, when it set one: it can only lower the cap.
  requestMaxUsd?: number | null
  claudeOnly?: boolean
  // The scan may reserve Claude's own web search: the discovery lane (lib/scan/runner.ts runDiscoverLane). Like every other paid step it
  // is reserved at its worst case before the call, under this scan's cap and the account's limits, and settled at what it cost.
  nativeSearch?: boolean
  // #846/#847: the owner's day/month account caps (lib/llm/spend-pool.ts accountLimits), reserved on tenant_spend_pools
  // in the same transaction as this scan's cap, for every priced step of the scan (#1167: models, render, TinyFish, Apollo /
  // PDL). Null when the runner reserves the owner pool itself for model calls (an account with its own operator entry:
  // PooledGuard), so a call is never counted twice; that account's other priced steps are counted on its own entry.
  // #1167: REQUIRED. A context opened without it (a cast, a JS caller) refuses every paid step ('account_limits_missing',
  // thrown before the ledger, so it writes no refusal row): a forgotten field must never mean a scan that skips the caps.
  accountLimits: PoolLimits | null
  clock?: () => number
}
const store = new AsyncLocalStorage<ScanSpendCtx>()
// a release of an unsent call's reservation that could not be saved (lib/llm/spend-guard.ts guardProvider) is recorded here
releaseFailure.report = e => { captureError(e, { source: 'worker', where: 'spend-guard:release-unsent', tenantId: store.getStore()?.tenantId, ref: store.getStore()?.jobId }) }
// #1167 (owner decision): an account at its day or month cap sends NOTHING. Once the account limit refused a paid step of this
// attempt, every later paid step of the attempt (search, fetch, render, enrichment, model) is refused before it is sent.
const accountStopped = new WeakSet<ScanSpendCtx>()
export const spendAttemptAccountStopped = (): boolean => { const c = store.getStore(); return !!c && accountStopped.has(c) }
// The runner's own guard of a NAMED account (PooledGuard) refuses a model call before the transport sees it: the runner reports
// it here, so the attempt stops the same way and the refusal is in the ledger (scan_spend_calls) like every other one.
export async function noteAccountLimitRefusal(kind: SpendKind): Promise<void> {
  const ctx = store.getStore()
  if (!ctx || accountStopped.has(ctx)) return
  accountStopped.add(ctx)
  await noteRefusal(ctx, kind, 0, OWNER_POOL_LIMIT_REASON, 'scan-spend-cap:note-account-limit', true)
}
// #1910: a search holds its own budget on what its questions really cost (lib/search/hermes-search.ts analyze) and refuses the next
// question before it reaches this ledger. That refusal is recorded here like every other one: a 'refused' row with what the question
// would have set aside and why. Nothing is reserved. The job's refusal count (spend_cap_refusals) stays what it was, the refusals of
// this ledger's own cap and of the account's limits: the search's budget is neither. Outside a scan: nothing to record.
export async function noteSearchBudgetRefusal(kind: SpendKind, usd: number, reason: string): Promise<void> {
  const ctx = store.getStore()
  if (ctx) await noteRefusal(ctx, kind, Number.isFinite(usd) && usd >= 0 ? usd : 0, reason.slice(0, 80), 'scan-spend-cap:note-search-budget', false)
}
async function noteRefusal(ctx: ScanSpendCtx, kind: SpendKind, usd: number, reason: string, where: string, counted: boolean): Promise<void> {
  const at = (ctx.clock ?? (() => Math.floor(Date.now() / 1000)))()
  try {
    await asDb(ctx.db).tx(function* (t: Tx): TxBody<void> {
      if (counted) yield* t.run('UPDATE scan_jobs SET spend_cap_refusals = spend_cap_refusals + 1 WHERE id = ? AND user_id = ?', [ctx.jobId, ctx.tenantId])
      yield* t.run("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 'refused', ?, ?, NULL)",
        [newId(), ctx.tenantId, ctx.jobId, Number.isSafeInteger(ctx.attempt) ? ctx.attempt : -1, kind, usd, reason, at])
    })
  } catch (e) { captureError(e, { source: 'worker', where, tenantId: ctx.tenantId, ref: ctx.jobId }) }
}
// #846/#847: a paid model call made for an account outside any scan (ownerGuarded paths: replies, drafts, sequences, SEO,
// qualification, the website read) reserves its worst case on the account's day/month windows at the transport, before
// the request, and settles to the known charge after it, including zero for a verified subscription answer. Set by lib/llm/owner-guard.ts for every account without
// its own operator entry (those keep their PooledGuard).
// limits null: the account's own PooledGuard (an operator-named account, lib/llm/owner-guard.ts) already reserved the
// call, so the transport adds nothing.
// stepsOnly (runWithTenantSpend): the context counts the non-model steps only; a model call in it still needs ownerGuarded's own context.
export interface AccountSpendCtx { db: DbLike; tenantId: string; limits: PoolLimits | null; clock?: () => number; stepsOnly?: boolean }
const accountStore = new AsyncLocalStorage<AccountSpendCtx>()
export function runWithAccountSpend<T>(ctx: AccountSpendCtx, fn: () => Promise<T>): Promise<T> { return accountStore.run(ctx, fn) }
// #1167: a tenant's work that can send paid steps outside the scan runner (the commenter import's enrichment, the site crawl,
// signal enrichment, SEO index checks, the fit-check page reads) runs in the tenant's account context, so its priced
// steps are counted on the account's day/month windows. The account's own limits: an operator-named account's entry, else
// the deployment defaults. A model call inside is refused here as it was with no context (no_spend_context): it goes through
// ownerGuarded, whose own inner context decides how it is counted, so nothing is counted twice. Inside a scan or an account context of the same tenant already: unchanged.
const tenantLimits = (tenantId: string): PoolLimits => ownerLimits(tenantId) ?? accountLimits(tenantId)
export function runWithTenantSpend<T>(db: DbLike, tenantId: string, fn: () => Promise<T>): Promise<T> {
  const open = store.getStore() ?? accountStore.getStore()
  if (open && open.tenantId === tenantId) return fn() // already counted on this tenant's windows (another tenant's context is never reused)
  // another tenant's scan context must not count this work: it runs outside it (a scan context wins over an account one)
  return store.exit(() => runWithAccountSpend({ db, tenantId, limits: tenantLimits(tenantId), stepsOnly: true }, fn))
}
// #846 review R2: a model call with neither a scan nor an account context is refused ('no_spend_context'): a new path
// that forgets its account cannot spend uncapped. The only way past is this explicit, named escape hatch, for work that
// is not an account's (offline evals, test doubles of the transport itself); test/spend-caps-846-847.test.ts lists
// every module allowed to call it.
export type UncappedReason = 'offline_eval' | 'test'
const uncappedStore = new AsyncLocalStorage<UncappedReason>()
export function runWithoutAccountSpend<T>(reason: UncappedReason, fn: () => Promise<T>): Promise<T> { return uncappedStore.run(reason, fn) }
const isModel = (kind: string) => kind === 'llm.anthropic' || kind === 'llm.anthropic.web_search' || kind === 'llm.openai'
// #1167: the account windows a paid step of a scan is counted on. A model call: the scan's accountLimits (null = the runner's own PooledGuard
// already counts it for an operator-named account, so it is never counted twice). Every OTHER priced step (TinyFish search / fetch past the
// free allowance, render, the BYOK Apollo / PDL lookups): the same windows, or the named account's own entry when the runner guards its
// models itself (the PooledGuard counts models only). A free step (US$0) moves no window.
const subscriptionResearchAI=(ctx:ScanSpendCtx,kind:string):boolean=>kind==='llm.anthropic'&&ctx.nativeSearch===true&&process.env.DAZL_HERMES_SEARCH==='1'&&((process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS??'').split(',').some(id=>id.trim()===ctx.tenantId&&id.trim()!=='*')||searchCapByUser(ctx.tenantId)!==null)
const windowsFor = (ctx: ScanSpendCtx, kind: string): PoolLimits | null => subscriptionResearchAI(ctx,kind)?null:(isModel(kind) ? ctx.accountLimits : ctx.accountLimits ?? tenantLimits(ctx.tenantId))
// Runs fn with the scan's spend context: every gated paid call inside it (awaited or not) reserves on this scan.
export function runWithScanSpend<T>(ctx: ScanSpendCtx, fn: () => Promise<T>): Promise<T> { return store.run(ctx, fn) }
export function scanSpendContext(): ScanSpendCtx | undefined { return store.getStore() }

// A kept row still uses cash room. Its model cost is the receipt's estimate, or the full hold if shutdown left no receipt.
export async function priorDiscoveryModelSpend(): Promise<{ modelUsd: number; cashHeldUsd: number }> {
  const ctx = scanSpendContext()
  let modelUsd = 0, cashHeldUsd = 0
  if (!ctx || ctx.attempt <= 1) return { modelUsd, cashHeldUsd }
  const rows = await asDb(ctx.db).all<{ reason: string; reserve_usd: number | string; status: 'settled' | 'kept' }>(`SELECT reason, reserve_usd, status FROM scan_spend_calls
    WHERE user_id = ? AND scan_job_id = ? AND attempt < ? AND kind = 'llm.anthropic'
      AND ((status IN ('settled', 'kept') AND reason LIKE ?) OR (status = 'kept' AND reason = ?))`,
    [ctx.tenantId, ctx.jobId, ctx.attempt, DISCOVERY_MODEL_REASON + '%', INTERRUPTED_MODEL_HOLD_REASON])
  for (const { reason, reserve_usd, status } of rows) {
    const held = status === 'kept' ? Number(reserve_usd) : 0
    const estimate = reason === INTERRUPTED_MODEL_HOLD_REASON ? held : Number(reason.slice(DISCOVERY_MODEL_REASON.length))
    if (!(estimate > 0 && Number.isFinite(estimate) && held >= 0 && Number.isFinite(held))) throw new SpendRefused('ledger_unavailable')
    modelUsd += estimate
    cashHeldUsd += held
  }
  return { modelUsd, cashHeldUsd }
}
// Work a scan starts that is not the scan's own spend (autopilot's outreach drafting, under its own guards) runs outside
// the scan's context: the cap neither counts nor refuses it.
export function outsideScanSpend<T>(fn: () => T): T { return store.exit(fn) }

// A paid step a scan's owner runs on that scan outside its runner (the owner retry of a held enrichment lookup,
// lib/enrich/index.ts retryHeldEnrichment) draws on the same scan's ledger, at the scan's current attempt, under the
// same cap and the scan's own run_budget.max_usd. A job that is not this tenant's still runs fn inside a context,
// so every paid call in it is refused (recorded as scan_not_found), never made outside the cap.
export async function runWithJobSpend<T>(d: DbLike, tenantId: string, jobId: string, fn: () => Promise<T>): Promise<T> {
  let j: { attempts: number | string; run_budget: string | null; csv_domain: string | null } | undefined
  // A read that fails leaves no job: every paid call in fn is then refused (the reservation cannot be made either).
  try { j = await asDb(d).get('SELECT attempts, run_budget, csv_domain FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId]) } catch { j = undefined }
  let requestMaxUsd: number | null = null
  if (j && !j.csv_domain && j.run_budget) {
    try { const m = (JSON.parse(j.run_budget) as { max_usd?: unknown } | null)?.max_usd; if (typeof m === 'number' && Number.isFinite(m) && m > 0) requestMaxUsd = m } catch { /* no budget: the cap alone */ }
  }
  // no PooledGuard runs here, so the account's own windows are carried whoever the owner is (it makes no model call today)
  return runWithScanSpend({ db: d, jobId, tenantId, attempt: j ? Number(j.attempts) : -1, cap: scanCapConfig(), requestMaxUsd, accountLimits: ownerLimits(tenantId) ?? accountLimits(tenantId) }, fn)
}

export function effectiveCapUsd(ctx: ScanSpendCtx): number | null {
  if (!ctx.cap.ok) return null
  const req = ctx.requestMaxUsd
  const c = typeof req === 'number' && Number.isFinite(req) && req > 0 ? Math.min(ctx.cap.capUsd, req) : ctx.cap.capUsd
  return Math.min(c, HARD_CAP_USD)
}

// A paid request of this attempt may have been billed and was left 'reserved' (a timeout, 5xx, unlisted status, unreadable answer): no
// further paid request of ANY vendor is made in this attempt, so a stage that swallows the failure cannot pay for a fallback before the
// scan ends. Process-local; across a restart the reaper/bind rules read the durable 'reserved' row instead.
const uncertainAttempts = new WeakSet<ScanSpendCtx>() // one entry per attempt: the context is opened once around the whole attempt

// The shutdown hook can run from another Next bundle and cannot await a marker write. Leave the affected attempt's
// model reservations out of the shutdown sweep until every marker is saved; reserved model rows already block stale reclaim.
const HAND_BACK_WRITES = Symbol.for('dazl.scan.handBackSpendWrites')
function handBackWrites(): Map<string, Set<string>> {
  const g = globalThis as unknown as Record<symbol, Map<string, Set<string>> | undefined>
  return (g[HAND_BACK_WRITES] ??= new Map())
}
const handBackKey = (tenant: string, job: string, attempt: number) => JSON.stringify([tenant, job, attempt])
export function trackHandBackSpend(job: ScanAttempt): () => void {
  const key = handBackKey(job.user_id, job.id, job.attempts), writes = new Set<string>(), tracked = handBackWrites()
  tracked.set(key, writes)
  return () => { if (tracked.get(key) === writes) tracked.delete(key) }
}
export function hasUnsavedSpendMarker(job: ScanAttempt): boolean {
  return (handBackWrites().get(handBackKey(job.user_id, job.id, job.attempts))?.size ?? 0) > 0
}
// A vendor answered a request with a documented rejection (429, 400, ...): counted, never retried, and no further paid request of ANY vendor in this attempt.
const rejectedAttempts = new WeakMap<ScanSpendCtx, number>()
const limitedAttempts = new WeakMap<ScanSpendCtx, { retryAt: number | null; calls: number }>()
// The provider's proven rate limit that stopped this attempt, with the latest time it gave and how many calls it refused; null when there was none.
export function spendAttemptLimit(): { retryAt: number | null; calls: number } | null { const c = store.getStore(); return (c && limitedAttempts.get(c)) ?? null }
// #382: the BYOK enrichment vendors (the tenant's OWN Apollo / PDL keys, the contact waterfall in lib/enrich/index.ts) are the
// exception. Their documented rejection (a bad key, a 429) stops THAT vendor for the rest of the attempt and nothing else: the
// waterfall's next provider is a different vendor on a different key and account, so an Apollo 401 says nothing about PDL, and it
// must not stop the scan's own steps after the waterfall (people search, buyer fit) either. It is never retried: every later
// reservation of the same vendor in this attempt is refused 'vendor_rejected'. A 404 stays attempt-wide (see rejected() below). It does not end the scan: the waterfall is a
// post-finish bonus and records its own skip (spendAttemptRejected() stays null). A maybe-billed call (uncertain) is unchanged:
// it still stops every paid request of the attempt, enrichment included.
const VENDOR_SCOPED_REJECTION: Partial<Record<SpendKind, 'apollo' | 'pdl'>> = { 'apollo.org': 'apollo', 'apollo.people': 'apollo', 'pdl.people': 'pdl' }
const rejectedVendors = new WeakMap<ScanSpendCtx, Map<'apollo' | 'pdl', number>>()
export function spendAttemptRejected(): number | null { const c = store.getStore(); return c && rejectedAttempts.has(c) ? rejectedAttempts.get(c)! : null }
// The documented rejection status one BYOK enrichment vendor answered in this attempt (null: none).
export function spendVendorRejected(vendor: 'apollo' | 'pdl'): number | null { const c = store.getStore(); return c ? rejectedVendors.get(c)?.get(vendor) ?? null : null }
export function spendAttemptUncertain(): boolean { const c = store.getStore(); return !!c && uncertainAttempts.has(c) }
export interface SpendHold {
  id: string
  kind: SpendKind
  usd: number
  // Move the reservation to the known charge, including zero for a verified subscription answer, or keep the full
  // hold with null. Once only; a settlement that cannot be saved never releases the reservation.
  settle(actualUsd: number | null, subscription?: { estimateUsd: number; discovery?: true }): Promise<void>
  // The request may have been billed and its outcome is unknown: the row stays 'reserved' and this attempt makes no further paid request.
  uncertain(): void
  // #1157: mark uncertainty durably when shutdown would otherwise release a free hold or keep an abandoned model hold.
  uncertainDurable(): Promise<void>
  // Close dispatch before awaiting settlement so no new call can start during the write. The scan ends with its refusal status;
  // a BYOK enrichment refusal may instead stop only that vendor (see VENDOR_SCOPED_REJECTION).
  // `limit`: the provider proved this refusal was its rate limit and ran nothing (lib/llm/gateway-busy.ts provenProviderLimit).
  rejected(status: number, limit?: { retryAt: number | null } | null): void
}

const reasonOf = (e: unknown): string => (e instanceof SpendRefused ? e.reason : 'cost_invalid').slice(0, 80)
const newId = () => randomBytes(10).toString('hex')

// Reserve a paid call's worst case on the current scan, before the call. Outside a scan: null (no gate here). Inside:
// a hold, or SpendRefused (recorded) when the cost cannot be stated, the setting is malformed, the job is not this
// tenant's running attempt, or the reservation would pass the cap. `cost` is a function so a pricing failure is
// recorded as the refusal.
export async function reserveScanSpend(kind: SpendKind, cost: () => number, nativeOwnerHold?: { id: string; bookedAt: number; loopGuard?: 'job' | 'cap' }): Promise<SpendHold | null> {
  const ctx = store.getStore()
  const nativeSearch = kind === 'llm.anthropic.web_search'
  if (nativeOwnerHold && (!nativeSearch || !/^n[0-9a-z]{9}$/.test(nativeOwnerHold.id) ||
      !Number.isSafeInteger(nativeOwnerHold.bookedAt) || nativeOwnerHold.bookedAt < 0 ||
      nativeOwnerHold.bookedAt > 253402300799 || ctx?.accountLimits !== null)) throw new SpendRefused('reservation_invalid')
  if (nativeSearch && (!(ctx?.claudeOnly || ctx?.nativeSearch) || asDb(ctx.db).kind !== 'sqlite')) throw new SpendRefused('qa_provider_disabled')
  // Outside a scan: a model call needs an account context (or the named escape hatch); a non-model step is counted on the account's windows
  // when it runs inside one (#1167), and is otherwise bounded by its own vendor caps (TinyFish's tenant / global daily caps).
  if (!ctx) return isModel(kind) ? reserveAccountSpend(kind, cost) : accountStore.getStore() ? reserveAccountSpend(kind, cost) : null
  if (uncertainAttempts.has(ctx)) throw new SpendRefused('accounting_uncertain')
  if (rejectedAttempts.has(ctx)) throw new SpendRefused('provider_rejected')
  const vendor = VENDOR_SCOPED_REJECTION[kind]
  if (vendor && rejectedVendors.get(ctx)?.has(vendor)) throw new SpendRefused('vendor_rejected') // its own reason: THIS vendor refused, not the scan's providers
  // #1167: a scan context opened without its account limits (a cast, a JS caller) spends NOTHING, model or not.
  if ((ctx as { accountLimits?: unknown }).accountLimits === undefined) throw new SpendRefused('account_limits_missing')
  const db = asDb(ctx.db)
  const now = ctx.clock ?? (() => Math.floor(Date.now() / 1000))
  const transportTime = now()
  if (nativeOwnerHold && nativeOwnerHold.bookedAt > transportTime) throw new SpendRefused('reservation_invalid')
  const at = nativeOwnerHold?.bookedAt ?? transportTime
  let usd = 0
  let early: string | null = null
  const cap = effectiveCapUsd(ctx)
  if (ctx.claudeOnly && !qaClaudeOnlyTransport(kind)) early = 'qa_provider_disabled'
  else if (cap === null) early = 'cap_config_invalid'
  else {
    try { usd = cost() } catch (e) { early = reasonOf(e) }
    if (!early && !(typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)) { early = 'cost_invalid'; usd = 0 }
  }
  if (!SPEND_KINDS.includes(kind)) { early = 'kind_unknown'; kind = String(kind).slice(0, 32) as SpendKind }
  const id = nativeOwnerHold?.id ?? newId()
  const attempt = Number.isSafeInteger(ctx.attempt) ? ctx.attempt : -1
  let refused: string | null
  try {
    refused = await db.tx(function* (t: Tx): TxBody<string | null> {
      let why = early
      // SQLite's immediate transaction serializes active reservations. An old play's possibly billed
      // amount stays fully reserved against its job and account windows; it is not an indefinite
      // mutex for a separately admitted play. Never replay a job with its own unresolved request.
      if (!why && nativeSearch && (yield* t.get(
        `SELECT 1 FROM scan_spend_calls s
         WHERE s.user_id = ? AND s.kind = ? AND s.status = 'reserved'
           AND (s.scan_job_id = ? OR EXISTS (
             SELECT 1 FROM scan_jobs j WHERE j.id = s.scan_job_id AND j.user_id = s.user_id
               AND j.status = 'running' AND j.attempts = s.attempt))
         LIMIT 1`, [ctx.tenantId, kind, ctx.jobId])))
        why = 'native_search_accounting_pending'
      // #1167: the account limit already refused a step of this attempt, or (for a step that is not itself counted on the windows)
      // a window is already at its cap: nothing more is sent. A named account's windows are its own entry's (ownerLimits).
      if (!why && nativeOwnerHold && !(yield* t.get(
        'SELECT 1 FROM tenant_spend_pools WHERE tenant_id = ? AND period = ? AND updated_at = ? AND reserved_usd = ? AND calls = 0 AND reported_usd = 0',
        [ctx.tenantId, 'p:' + nativeOwnerHold.id, nativeOwnerHold.bookedAt, usd]))) why = 'reservation_invalid'
      if (!why && accountStopped.has(ctx)) why = OWNER_POOL_LIMIT_REASON
      // a free step moves no window but is still refused once a window is at its cap (an account at its limit sends nothing)
      const acct = ctx.accountLimits ?? tenantLimits(ctx.tenantId)
      if (!why && usd === 0 && !isModel(kind) && acct && (yield* poolWindowsFull(t, ctx.tenantId, acct, at))) why = OWNER_POOL_LIMIT_REASON
      // #846/#847 + #1167: the owner's day/month caps first, in this same transaction, for EVERY priced step; refused there, the scan's cap is untouched.
      const windows = windowsFor(ctx, kind)
      const pool = !why && windows && (isModel(kind) || usd > 0) ? windows : null
      if (pool && !(yield* reservePoolWindows(t, ctx.tenantId, pool, usd, at))) why = OWNER_POOL_LIMIT_REASON
      if (!why) {
        // claimed_at is refreshed with the reservation FROM THE DATABASE CLOCK inside the statement: a live attempt holding a
        // reserved (possibly billed) call must not be reapable. PG clock_timestamp() (NOT now(), which is the transaction's
        // start) is evaluated when the SET clause runs - AFTER this statement's row-lock wait - so a long wait cannot write a
        // pre-wait (already stale) time, and no app/DB clock skew exists. A reaper statement blocked on this row lock re-checks
        // the NEW row version after commit (EPQ): the fresh claimed_at excludes it from BOTH reaper statements - never
        // re-queued pending with a reserved call, never finalized while live. Invariant (enforced in store.ts, not just stated):
        // the reaper's stale cutoff and the queue lease are floored above the longest vendor call; settle refreshes again after
        // a REAL transition so a settled call never leaves the row stale. The settle refresh does NOT protect a call that
        // outlives the lease - only the floor does.
        const dbClock = t.kind === 'pg' ? "CAST(floor(extract(epoch from clock_timestamp())) AS BIGINT)" : "CAST(strftime('%s','now') AS INTEGER)"
        const r = yield* t.run(
          `UPDATE scan_jobs SET spend_cap_usd = CASE WHEN spend_cap_usd IS NOT NULL AND spend_cap_usd < ? THEN spend_cap_usd ELSE ? END,
             spend_cap_reserved_usd = spend_cap_reserved_usd + ?, claimed_at = ${dbClock}
           WHERE id = ? AND user_id = ? AND attempts = ? AND status IN ('running', 'done')
             AND (? = 1 OR spend_cap_reserved_usd + ? <= (CASE WHEN spend_cap_usd IS NOT NULL AND spend_cap_usd < ? THEN spend_cap_usd ELSE ? END) + ?)`,
          [cap!, cap!, usd, ctx.jobId, ctx.tenantId, attempt, subscriptionResearchAI(ctx,kind)?1:0, usd, cap!, cap!, EPS])
        if (r.changes === 1) {
          yield* t.run("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 'reserved', ?, ?, NULL)",
            [id, ctx.tenantId, ctx.jobId, attempt, kind, usd, nativeOwnerHold?.loopGuard ? 'native_loop:' + nativeOwnerHold.loopGuard + ':0' : null, at])
          return null
        }
        // Why it did not fit, read under the same lock: another tenant's (or no) job, a lost attempt, a finished job, or the cap.
        // 'over_cap' means the scan's RECORDED cap refused: that cap is min(fixed cap, the run's own max_usd, earlier
        // attempts' persisted floor), and which of those was binding is NOT recoverable here (an earlier lower operator
        // setting leaves the same floor as a run budget), so the reason names no origin (#1006).
        if (pool) yield* releasePoolWindows(t, ctx.tenantId, pool, usd, at)
        const j = yield* t.get<{ attempts: number | string; status: string }>('SELECT attempts, status FROM scan_jobs WHERE id = ? AND user_id = ?', [ctx.jobId, ctx.tenantId])
        why = !j ? 'scan_not_found' : Number(j.attempts) !== attempt ? 'ownership_lost' : j.status !== 'running' && j.status !== 'done' ? 'scan_not_active' : 'over_cap'
      }
      yield* t.run('UPDATE scan_jobs SET spend_cap_refusals = spend_cap_refusals + 1 WHERE id = ? AND user_id = ?', [ctx.jobId, ctx.tenantId])
      yield* t.run("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES (?, ?, ?, ?, ?, ?, NULL, 'refused', ?, ?, NULL)",
        [id, ctx.tenantId, ctx.jobId, attempt, kind, usd, why, at])
      return why
    })
  } catch (e) {
    // The store did not answer: no reservation exists, so the call must not happen. Logged, since it cannot be recorded.
    captureError(e, { source: 'worker', where: 'scan-spend-cap:reserve', tenantId: ctx.tenantId, ref: ctx.jobId })
    throw new SpendRefused('ledger_unavailable')
  }
  if (refused === OWNER_POOL_LIMIT_REASON) accountStopped.add(ctx)
  if (refused) throw new SpendRefused(refused)
  const w = windowsFor(ctx, kind)
  const pooled = w && (isModel(kind) || usd > 0) ? w : null
  let done = false
  return {
    id, kind, usd,
    // #1157: the maybe-billed fact must outlive this process. The row stays 'reserved' either way; without a durable mark a free (US$0)
    // call flagged here (a 402 billing error) would look like any free call a lost attempt left behind, and lib/scan/free-orphans.ts would settle it at $0.
    uncertain() { done = true; uncertainAttempts.add(ctx) },
    async uncertainDurable() {
      done = true; uncertainAttempts.add(ctx)
      // The shutdown sweep also converts unmarked model reservations to kept rows and can then requeue the job.
      if (usd !== 0 && kind !== 'llm.anthropic') return
      const writes = kind === 'llm.anthropic' ? handBackWrites().get(handBackKey(ctx.tenantId, ctx.jobId, attempt)) : undefined
      writes?.add(id)
      try {
        const saved = await db.run("UPDATE scan_spend_calls SET reason = 'maybe_billed' WHERE id = ? AND user_id = ? AND scan_job_id = ? AND status = 'reserved'", [id, ctx.tenantId, ctx.jobId])
        if (saved.changes === 1) writes?.delete(id)
      } catch (e) { captureError(e, { source: 'worker', where: 'scan-spend-cap:mark-uncertain', tenantId: ctx.tenantId, ref: ctx.jobId }) }
    },
    rejected(status, limit) {
      if (limit) limitedAttempts.set(ctx, { retryAt: Math.max(limit.retryAt ?? 0, limitedAttempts.get(ctx)?.retryAt ?? 0) || null, calls: (limitedAttempts.get(ctx)?.calls ?? 0) + 1 })
      // A 404 is not scoped: no source shows an Apollo not-found is unbilled or harmless, so it keeps the attempt-wide stop (PDL's
      // documented, unbilled 404 no-match never calls rejected()).
      if (vendor && status !== 404) { const m = rejectedVendors.get(ctx) ?? new Map<'apollo' | 'pdl', number>(); if (!m.has(vendor)) m.set(vendor, status); rejectedVendors.set(ctx, m) }
      else if (!rejectedAttempts.has(ctx)) rejectedAttempts.set(ctx, status)
    },
    async settle(actualUsd, subscription) {
      if (done) return
      done = true
      const actual = typeof actualUsd === 'number' && Number.isFinite(actualUsd) && actualUsd >= 0 ? actualUsd : null
      // Persist the reason for zero and the discovery estimate atomically with the cash movement, not in a best-effort trace.
      const receipt = kind === 'llm.anthropic' && subscription && (actual === 0 || actual === null)
        ? (subscription.discovery ? DISCOVERY_MODEL_REASON : SUBSCRIPTION_MODEL_REASON + 'completion:') + subscription.estimateUsd : null
      const write = () => db.tx(function* (t: Tx): TxBody<void> {
        const settlement = [actual === null ? 'kept' : 'settled', actual, now()]
        const scope = [id, ctx.tenantId, ctx.jobId]
        // A terminal native hold may become nonblocking to a different scan only after terminal expiry.
        // A delayed response from the old worker cannot settle it after that terminal transition.
        const r = nativeSearch
          ? yield* t.run(`UPDATE scan_spend_calls SET status = ?, actual_usd = ?, settled_at = ?,
                reason = CASE WHEN substr(reason,1,12) = 'native_loop:' THEN NULL ELSE reason END
              WHERE id = ? AND user_id = ? AND scan_job_id = ? AND status = 'reserved' AND attempt = ?
                AND EXISTS (SELECT 1 FROM scan_jobs WHERE id = ? AND user_id = ? AND status = 'running'
                  AND attempts = ? AND claimed_at IS NOT NULL)`, [...settlement, ...scope, attempt, ctx.jobId, ctx.tenantId, attempt])
          : yield* t.run("UPDATE scan_spend_calls SET status = ?, actual_usd = ?, settled_at = ?, reason = COALESCE(?, reason) WHERE id = ? AND user_id = ? AND scan_job_id = ? AND status = 'reserved'", [...settlement, receipt, ...scope])
        if (nativeSearch && r.changes !== 1) throw new SpendRefused('ownership_lost')
        // Lock order (#846 review R3): the account's pool rows BEFORE the scan_jobs row, as reserve takes them, so a settle
        // and a parallel reservation of the same scan can never wait on each other in a cycle (a Postgres deadlock).
        // scan_spend_calls above is this hold's own row: no other transaction locks it.
        const moved = r.changes === 1 && actual !== null
        // The growth funnel reads reported_usd as model charges only. Non-model steps move only reserved_usd, which the caps check (#1167).
        if (moved && pooled) yield* settlePoolWindows(t, ctx.tenantId, pooled, actual - usd, isModel(kind) ? actual : 0, at, now())
        if (r.changes === 1) {
          // A REAL reserved->settled/kept transition proves this hold's attempt was alive when its vendor call ended: refresh
          // its claim (DB clock at statement time) so a long call is not reaped mid-settle. A REPLAYED settle changes no spend
          // row, so it refreshes nothing - an old hold must never extend a NEWER attempt's lease (the attempts fence), nor a
          // job it no longer owns.
          const dbClock = t.kind === 'pg' ? "CAST(floor(extract(epoch from clock_timestamp())) AS BIGINT)" : "CAST(strftime('%s','now') AS INTEGER)"
          yield* t.run(`UPDATE scan_jobs SET claimed_at = ${dbClock} WHERE id = ? AND user_id = ? AND attempts = ? AND status = 'running'`,
            [ctx.jobId, ctx.tenantId, attempt])
        }
        if (!moved) return // a replay, or nothing to move: the worst case stands
        const delta = actual - usd
        if (delta !== 0) yield* t.run('UPDATE scan_jobs SET spend_cap_reserved_usd = CASE WHEN spend_cap_reserved_usd + ? < 0 THEN 0 ELSE spend_cap_reserved_usd + ? END WHERE id = ? AND user_id = ?',
          [delta, delta, ctx.jobId, ctx.tenantId])
      })
      try { await write() } catch {
        try { await write() } catch (e) {
          // The accounting did not land (the transaction rolled back, so the row stays 'reserved' at its worst case): same stop as a
          // maybe-billed call. No further paid request in this attempt, and the scan ends accounting_uncertain, not done.
          uncertainAttempts.add(ctx)
          captureError(e, { source: 'worker', where: 'scan-spend-cap:settle', tenantId: ctx.tenantId, ref: ctx.jobId })
          // Caller must not move its linked owner reservation if the transport settlement never committed,
          // including delayed work resumed outside the old attempt's async context.
          if (nativeSearch) throw e
        }
      }
    },
  }
}

// The account path (see AccountSpendCtx): outside a scan, a model call of an account with a context reserves on its
// day/month windows, or is refused (OWNER_POOL_LIMIT_REASON) before anything is sent. No context: refused
// ('no_spend_context'), unless the explicit runWithoutAccountSpend escape hatch is open.
const unsettledAccounts = new WeakSet<AccountSpendCtx>() // an account context whose settle failed twice: it reserves nothing more
async function reserveAccountSpend(kind: SpendKind, cost: () => number): Promise<SpendHold | null> {
  const a = accountStore.getStore()
  if (!a) {
    if (uncappedStore.getStore()) return null
    throw new SpendRefused('no_spend_context')
  }
  if (a.stepsOnly && isModel(kind)) throw new SpendRefused('no_spend_context') // as with no context at all: models go through ownerGuarded
  // limits null = an operator-named account whose PooledGuard counts its MODEL calls; its other priced steps are counted on its own entry (#1167)
  const limits = a.limits ?? (isModel(kind) ? null : tenantLimits(a.tenantId))
  if (!limits) return null
  if (unsettledAccounts.has(a)) throw new SpendRefused('accounting_unsettled')
  const db = asDb(a.db)
  const now = a.clock ?? (() => Math.floor(Date.now() / 1000))
  const at = now()
  let usd: number
  try { usd = cost() } catch (e) { throw e instanceof SpendRefused ? e : new SpendRefused('cost_invalid') }
  if (!(typeof usd === 'number' && Number.isFinite(usd) && usd >= 0)) throw new SpendRefused('cost_invalid')
  let ok: boolean
  // #1167: a free step moves no window, but an account already at its day or month cap sends nothing, free or not
  try { ok = await db.tx(function* (t: Tx): TxBody<boolean> { return usd === 0 && !isModel(kind) ? !(yield* poolWindowsFull(t, a.tenantId, limits, at)) : yield* reservePoolWindows(t, a.tenantId, limits, usd, at) }) } catch (e) {
    // The store did not answer: no reservation exists, so the call must not happen.
    captureError(e, { source: 'worker', where: 'account-spend-cap:reserve', tenantId: a.tenantId })
    throw new SpendRefused('reservation_not_saved')
  }
  if (!ok) throw new SpendRefused(OWNER_POOL_LIMIT_REASON)
  if (usd === 0 && !isModel(kind)) return null // free: nothing reserved, nothing to settle
  let done = false
  return {
    id: newId(), kind, usd,
    uncertain() { done = true }, // maybe billed: the worst case stays reserved
    async uncertainDurable() { done = true },
    rejected() { /* outside a scan there is no attempt to stop; the caller sees the provider's error */ },
    async settle(actualUsd) {
      if (done) return
      done = true
      const actual = typeof actualUsd === 'number' && Number.isFinite(actualUsd) && actualUsd >= 0 ? actualUsd : null
      if (actual === null) return // the worst case stands
      const write = () => db.tx(function* (t: Tx): TxBody<void> { yield* settlePoolWindows(t, a.tenantId, limits, actual - usd, isModel(kind) ? actual : 0, at, now()) }) // reported: models only, as above
      try { await write() } catch {
        try { await write() } catch (e) {
          // Unsaved: the worst case stands, but the window may be missing its row. This context makes no further paid request.
          unsettledAccounts.add(a)
          captureError(e, { source: 'worker', where: 'account-spend-cap:settle', tenantId: a.tenantId })
        }
      }
    },
  }
}

export interface ScanSpendRow { spend_cap_usd: number | null; spend_cap_reserved_usd: number; spend_cap_refusals: number }
export async function scanSpendRow(d: DbLike, jobId: string, tenantId: string): Promise<ScanSpendRow | undefined> {
  const r = await asDb(d).get<{ spend_cap_usd: number | string | null; spend_cap_reserved_usd: number | string; spend_cap_refusals: number | string }>(
    'SELECT spend_cap_usd, spend_cap_reserved_usd, spend_cap_refusals FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId])
  return r && { spend_cap_usd: r.spend_cap_usd === null ? null : Number(r.spend_cap_usd), spend_cap_reserved_usd: Number(r.spend_cap_reserved_usd), spend_cap_refusals: Number(r.spend_cap_refusals) }
}
export interface ScanSpendCall { id: string; scan_job_id: string; attempt: number; kind: string; reserve_usd: number; actual_usd: number | null; status: string; reason: string | null; created_at: number }
export async function scanSpendCalls(d: DbLike, jobId: string, tenantId: string): Promise<ScanSpendCall[]> {
  const rows = await asDb(d).all<Record<string, unknown>>('SELECT id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at FROM scan_spend_calls WHERE scan_job_id = ? AND user_id = ? ORDER BY created_at, id', [jobId, tenantId])
  return rows.map(r => ({ id: String(r.id), scan_job_id: String(r.scan_job_id), attempt: Number(r.attempt), kind: String(r.kind), reserve_usd: Number(r.reserve_usd), actual_usd: r.actual_usd === null ? null : Number(r.actual_usd), status: String(r.status), reason: r.reason === null ? null : String(r.reason), created_at: Number(r.created_at) }))
}

// A database made when the cap was lower carries that number inside the column's CHECK, and SQLite has no ALTER for a CHECK.
// Widening a CHECK changes no stored row, so the table's definition text is edited in place (the procedure SQLite documents for
// this case), inside one transaction, and only when the old bound is found exactly once. The schema is re-read and checked after.
function widenStoredCapBound(db: Database.Database): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'scan_jobs'").get() as { sql: string } | undefined
  if (!row) return
  for (const old of OLD_STORE_CAP_BOUNDS_USD) {
    const before = `spend_cap_usd <= ${old})`, after = `spend_cap_usd <= ${STORE_CAP_BOUND_USD})`
    if (row.sql.split(before).length !== 2) continue
    const version = Number(db.pragma('schema_version', { simple: true }))
    db.unsafeMode(true)
    try {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.pragma('writable_schema = ON')
        db.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = 'scan_jobs'").run(before, after)
        db.pragma(`schema_version = ${version + 1}`)
        db.pragma('writable_schema = OFF')
        db.exec('COMMIT')
      } catch (e) { db.pragma('writable_schema = OFF'); db.exec('ROLLBACK'); throw e }
    } finally { db.unsafeMode(false) }
    const check = db.pragma('integrity_check', { simple: true })
    if (check !== 'ok') throw new Error('scan_jobs cap bound: integrity check failed after widening: ' + String(check))
    return
  }
}

// SQLite side; Postgres uses the checked-in migrations.
export function migrateScanSpendCap(db: Database.Database): void {
  const has = (c: string) => (db.prepare('PRAGMA table_info(scan_jobs)').all() as { name: string }[]).some(r => r.name === c)
  if (!has('spend_cap_usd')) db.exec(`ALTER TABLE scan_jobs ADD COLUMN spend_cap_usd REAL CHECK (spend_cap_usd IS NULL OR (spend_cap_usd > 0 AND spend_cap_usd <= ${STORE_CAP_BOUND_USD}))`)
  if (!has('spend_cap_reserved_usd')) db.exec('ALTER TABLE scan_jobs ADD COLUMN spend_cap_reserved_usd REAL NOT NULL DEFAULT 0 CHECK (spend_cap_reserved_usd >= 0)')
  if (!has('spend_cap_refusals')) db.exec('ALTER TABLE scan_jobs ADD COLUMN spend_cap_refusals INTEGER NOT NULL DEFAULT 0')
  widenStoredCapBound(db)
  db.exec(scanSpendSchemaSql())
}
