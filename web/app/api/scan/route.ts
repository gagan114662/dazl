import { getMasterKey } from '@/lib/secrets'
import { recordQueuedWebsiteApproval, verifyWebsiteApproval, WEBSITE_PROFILE_REVIEW_MODE } from '@/lib/scan/website-profile-provenance'
import { decisionRows } from '@/lib/scan/intelligence'
import { captureSellerDecisions } from '@/lib/scan/store'
import { randomBytes } from 'node:crypto'
import { after, NextRequest, NextResponse } from 'next/server'
import { cleanText } from '@/lib/validate'
import { clientIp, rateLimit } from '@/lib/rate-limit'
import { searchStarted } from '@/lib/analytics/funnel'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { onWaitingList, WAITING_LIST_COPY } from '@/lib/scan/waiting-list'
import { isHistoricalSearch } from '@/lib/scan/retry-same-search'
import { saveTypedOffer } from '@/lib/scan/typed-offer'
import { sameOriginJson } from '@/lib/same-origin'
import { MAX_QUERY, budgetedIcp, icpLoss, normalizeIcp } from '@/lib/scan/icp'
import { applyCarriedExclusions, carryAdmission } from '@/lib/scan/carry-exclusions'
import { requestTarget } from '@/lib/scan/request-target'
import { retainedReviewedTarget } from '@/lib/scan/request-target-history'
import { applyReviewedDraft } from '@/lib/scan/seller-research'
import { countActiveJobs, createJob, createQueryJob, pinAdmittedStrictJob } from '@/lib/scan/store'
import { hasKey } from '@/lib/llm/key-store'
import { planQuota, readPlan, scansThisMonth } from '@/lib/plans'
import { getDb, sqliteDb } from '@/lib/db/client'
import { admitScan } from '@/lib/db/admit-scan'
import { companyFirstDiscoveryEnabled, markCompanyFirstBudget } from '@/lib/company-first/product-discovery'
import { normalizeSources } from '@/lib/sources'
import { reserveStrictLocalSlot, runStrictLocalJob } from '@/lib/scan/strict-local-launch'
import type { Job } from '@/lib/scan/runner'
import { kickRunner, pickVendor } from '@/lib/scan/runner'
import { runOnTag } from '@/lib/ops/release-role'
import { recordTrialScan, trialStatus } from '@/lib/scan/trial'
import { readSellerLine } from '@/lib/auth-db'
import { isFirst5NativeSearchRequest, isManualNativeTargetRequest, QA_NATIVE_WEB_SEARCH_OWN_KEY_MESSAGE, QA_NATIVE_WEB_SEARCH_POLICY, QA_CLAUDE_ONLY, QA_LOCAL_EXECUTION, isFirst5RequestMode, qaClaudeOnlyBudget, strictLocalTopologySupported } from '@/lib/scan/qa-provider-policy'
import { describeRunBudget, normalizeScanBudget } from '@/lib/scan/run-budget'
import { firstPlayPeopleCap, peopleSearchEnabled } from '@/lib/people/people-search'
import { effectiveFirstPlayLeadCaps, firstPlayLeadCaps } from '@/lib/people/first-play-cap'
import { limits as tinyfishLimits, tinyfishEnabled } from '@/lib/search/tinyfish'
import { connectorStatus } from '@/lib/connectors/store'
import { estimateForBody, keyedModel } from '@/lib/scan/estimate-request'
import { admitTrialScan, linkTrialReservation, releaseTrialReservation, trialPrincipal, trialQaExempt } from '@/lib/billing/trial-budget'

import { denied } from '@/lib/workspace-access'
import { completeOffer, confirmedPlayOffer, effectiveOffer } from '@/lib/scan/play-offer'
import { readTenantOffer } from '@/lib/outreach/play-memory'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { bindOperationKey, briefHash, OPERATION_KEY_HEADER, requestOperationKey, startedOperation, startedOperationTx, type StartedOperation } from '@/lib/scan/operation-key'

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (onWaitingList(user.tenantId)) return NextResponse.json({ error: 'waiting_list', message: WAITING_LIST_COPY }, { status: 403 })

  // GetFoolish/dazl-qa#43: a request that names itself (Idempotency-Key, or operation_key in the body) is answered with the job
  // it already started, if it did: before any check that the first start itself changed (the active slot, the month's count,
  // the trial attempts) and before anything is reserved. A key in the header is looked up before the hourly start limit
  // too, so re-sending a start neither uses that limit up nor is refused by it. No key: start() runs exactly as it always did.
  const headerKey = req.headers.get(OPERATION_KEY_HEADER)
  let early: { body: Body; operation: Operation } | null = null
  if (headerKey !== null) {
    if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
    const body = await req.json().catch(() => null)
    const operation = operationOf(user.tenantId, headerKey, body)
    if (!operation || !('key' in operation)) return operation ?? invalidOperationKey()
    const first = await operation.repeated()
    if (first) return first
    early = { body, operation }
  }

  // The explicitly listed acceptance principal already has the QA quota lift.
  // Resolve it from server-owned workspace data, never a request/session email.
  // This removes only its hourly throttle; spend and active-job guards still run.
  const hourlyQa = !!(process.env.DAZL_SCAN_HOURLY_QA_EXEMPT ?? '').trim() &&
    trialQaExempt((await trialPrincipal(await getDb(), user))?.email ?? '', { DAZL_TRIAL_QA_EXEMPT: process.env.DAZL_SCAN_HOURLY_QA_EXEMPT })
  const rl = hourlyQa ? { ok: true, retryAfterS: 0, unavailable: undefined } : await rateLimit(`scan:${user.tenantId}`, 10, 60 * 60 * 1000)
  // the shared limit could not be checked: no scan and no trial admission (lib/rate-limit.ts fails closed)
  if (rl.unavailable) return NextResponse.json({ error: 'Scans are briefly unavailable. Try again in a moment.', code: 'limits_unavailable' }, { status: 503, headers: { 'Retry-After': String(rl.retryAfterS) } })
  if (!rl.ok) return NextResponse.json({ error: 'Too many scans. Try again later.' }, { status: 429, headers: { 'Retry-After': String(rl.retryAfterS) } })

  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const body = early ? early.body : await req.json().catch(() => null)
  const operation = early ? early.operation : operationOf(user.tenantId, null, body)
  if (!operation) return start(req, user, body, null)
  if (!('key' in operation)) return operation
  // Starts with one key from one workspace run one after another in this process: a duplicate that arrives while the first
  // is still being admitted (its trial budget reserved, its job not yet written) waits for it, then finds its job. Without
  // this the duplicate could be refused by the first one's own reservation before there is a job to answer it with.
  const slot = `${user.tenantId}\n${operation.key}`
  const before = inFlight.get(slot)
  const run = (async () => {
    if (before) await before.catch(() => { /* the earlier request's failure is its own */ })
    const answered = await operation.repeated() ?? await start(req, user, body, operation)
    // A refusal can still be the doing of the same request admitted elsewhere (another process took the slot, the last
    // monthly scan or the last trial attempt after the lookup here): the key is read once more before a refusal is returned.
    return answered.status >= 400 ? await operation.repeated() ?? answered : answered
  })()
  inFlight.set(slot, run)
  try { return await run } finally { if (inFlight.get(slot) === run) inFlight.delete(slot) }
}

const inFlight = new Map<string, Promise<Response>>()
const invalidOperationKey = () => NextResponse.json({ error: 'invalid_operation_key', message: 'The Idempotency-Key must be 8 to 128 letters, digits or . _ : - and match operation_key when both are sent. Nothing started.' }, { status: 400 })

type Operation = { key: string; hash: string; answer: (first: StartedOperation | null) => NextResponse | null; repeated: () => Promise<NextResponse | null> }

// The operation a request names: null when it carries no key, a 400 when the key (or a body too deep to compare) is unusable.
function operationOf(tenantId: string, header: string | null, body: Body): Operation | NextResponse | null {
  const key = requestOperationKey(header, body)
  if (key === null) return null
  if (key === false) return invalidOperationKey()
  let hash: string
  try { hash = briefHash(body) } catch { return NextResponse.json({ error: 'invalid_operation_key', message: 'This request is nested too deeply to be compared with an earlier one. Nothing started.' }, { status: 400 }) }
  const answer = (first: StartedOperation | null) => {
    if (!first) return null
    // the same key under a different request: refused, and it names no job
    if (!first.same) return NextResponse.json({ error: 'operation_key_conflict', message: 'This Idempotency-Key was already used for a different search. Send a new key for a new search. Nothing started.' }, { status: 409 })
    return NextResponse.json({ job_id: first.job_id, status: first.status, repeat: true }, { status: 200 })
  }
  // read from the store the admission transaction writes the job and its key to
  return { key, hash, answer, repeated: async () => answer(await startedOperation(sqliteDb(getScanDb()), tenantId, key, hash)) }
}

type Body = Awaited<ReturnType<NextRequest['json']>> // the parsed JSON body, read field by field below as it always was

async function start(req: NextRequest, user: NonNullable<Awaited<ReturnType<typeof requireUser>>>, body: Body, operation: Operation | null) {
  // Preferred input: free text, plus an optional profile the user already reviewed or edited.
  const query = cleanText(body?.query, MAX_QUERY)
  const websiteReview = body?.mode === WEBSITE_PROFILE_REVIEW_MODE
  if (websiteReview !== (body?.website_approval_receipt !== undefined)) return NextResponse.json({ error: 'website_review_stale' }, { status: 409 })

  // #917: a supplied profile is the person's explicit criteria. Anything normalizeIcp would drop or cut (a 7th exclusion,
  // a 161-char item, a 301-char summary) is refused here, with field/item detail, before any offer read, reservation,
  // trial admission or queue insert - never silently narrowed into a wider scan.
  const lost = body?.icp && typeof body.icp === 'object' ? icpLoss(body.icp) : []
  if (lost.length) return NextResponse.json({ error: 'profile_lossy', message: 'Part of this profile would be cut or ignored. Fix the listed fields - nothing was dropped silently.', loss: lost }, { status: 400 })
  const icp = body?.icp === undefined || body?.icp === null ? null : normalizeIcp(body.icp)
  if (body?.icp !== undefined && body?.icp !== null && !icp) return NextResponse.json({ error: 'The profile needs a summary' }, { status: 400 })
  // Reviewed exclusions carried into a different-offer play (lib/scan/carry-exclusions.ts): refused whole if they cannot fit.
  const carry = !icp ? carryAdmission(body?.carry_exclude) : { ok: true as const, stub: null }
  if (!carry.ok) return NextResponse.json({ error: carry.error }, { status: 400 })
  const manualTarget = isManualNativeTargetRequest(body?.mode, body?.budget)
  if (manualTarget && (!icp || body?.reviewed !== undefined || body?.research_decisions !== undefined)) {
    return NextResponse.json({ error: 'invalid_target_review', message: 'Confirm the target for this search separately from saved research decisions. Nothing started.' }, { status: 400 })
  }
  // Legacy input, still accepted for older clients.
  const business_name = cleanText(body?.business_name, 150)
  const industry = cleanText(body?.industry, 100)
  const location = cleanText(body?.location, 100)
  if (query.length < 3 && (!business_name || !industry || !location)) {
    return NextResponse.json({ error: 'Describe who you are looking for' }, { status: 400 })
  }
  // What the tenant sells for THIS play (lib/scan/play-offer.ts): the offer reviewed with the profile, stored with the
  // play. Without one, the play records the business profile's offer; a request that states a different offer is
  // refused until the caller chooses which one this play is for, before anything is queued or counted.
  const seller = await readSellerLine(await getDb(), user.tenantId)
  let inheritedOffer = ''
  let recordedOffer: string | null = null
  const offerSupplied = body?.offer !== undefined && body?.offer !== null
  let offer = offerSupplied ? (completeOffer(body.offer) ?? '') : ''
  if (offerSupplied && offer.length < 3) return NextResponse.json({ error: 'Say in a few words what you sell for this play' }, { status: 400 })
  // The next run of the same play (#349): the offer this tenant already confirmed for this exact request, while the
  // profile says what it says now, is this run's offer too. Nothing confirmed: the checks below, unchanged.
  if (!offerSupplied && query.length >= 3) {
    try {
      const confirmed = await confirmedPlayOffer(getScanDb(), user.tenantId, query, seller)
      if (confirmed?.offer === null) return NextResponse.json({ error: 'offer_conflict', stated: null, saved: '', incomplete: true }, { status: 409 })
      offer = confirmed?.offer ?? ''
    } catch (e) { captureError(e, { source: 'route', where: '/api/scan', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) }); return NextResponse.json({ error: 'offer_unreadable' }, { status: 503 }) }
  }
  if (query.length >= 3 && !offer) {
    // the same inputs drafting reads later (draftOffer: this play's seller snapshot, then the tenant's Memory positioning or
    // profile offer), so a conflict surfaces here, at creation, for a Memory-only tenant too
    let tenant: string | null
    try { tenant = readTenantOffer(getScanDb(), user.tenantId) } catch (e) { captureError(e, { source: 'route', where: '/api/scan', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) }); return NextResponse.json({ error: 'offer_unreadable' }, { status: 503 }) }
    const e = effectiveOffer({ seller, query }, tenant, { newPlay: true })
    const conflict = e.conflict ?? (!e.offer || e.source === 'request'
      ? { stated: e.offer, recorded: '', incomplete: true as const } : null)
    if (conflict) return NextResponse.json({ error: 'offer_conflict', stated: conflict.stated, saved: conflict.recorded, ...(conflict.ambiguous ? { ambiguous: true } : {}), ...(conflict.incomplete ? { incomplete: true } : {}), ...(conflict.freshTarget ? { fresh_target: true } : {}), ...(conflict.withdrawn ? { withdrawn: conflict.withdrawn } : {}) }, { status: 409 })
    inheritedOffer = e.offer ?? ''
    // Without a saved seller line, pin the effective offer separately from an explicit confirmation.
    if (e.source === 'profile') recordedOffer = e.offer
  }

  // The reviewed draft corrects the stored research per offer (#379): confirmed/sourced statements for THIS play's
  // offer join the effective profile the runner retrieves and grades with; another offer's never do. The binding offer
  // is the play's own when stated, else the same effective offer the play will run with (seller snapshot, then the
  // tenant's positioning/profile): a play that relies on the profile offer still gets the review semantics. The total
  // budget is enforced here, BEFORE anything is reserved, queued or counted: an oversized profile is refused whole,
  // never silently truncated (lib/scan/icp.ts budgetedIcp).
  let bindOffer = offer || inheritedOffer
  if (icp && !bindOffer) {
    let tenantContext: string | null
    try { tenantContext = readTenantOffer(getScanDb(), user.tenantId) } catch (e) { captureError(e, { source: 'route', where: '/api/scan', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) }); return NextResponse.json({ error: 'offer_unreadable' }, { status: 503 }) }
    bindOffer = effectiveOffer({ seller, query }, tenantContext).offer ?? ''
  }
  // reviewed: false = the profile is carried exactly as stored (a saved business profile reused for a first scan):
  // nothing in it is confirmed or rejected by this request alone (applyReviewedDraft).
  const reviewedProfile = icp && bindOffer ? applyReviewedDraft(icp, bindOffer, { reviewed: body?.reviewed === true }) : icp
  const retained = body?.reviewed !== true && !manualTarget && await retainedReviewedTarget(getScanDb(), user.tenantId, query, reviewedProfile)
  const projected = reviewedProfile ? requestTarget(query, reviewedProfile, body?.reviewed === true || manualTarget || retained) : null
  const fromQuery = projected !== reviewedProfile
  const effective = projected && carry.stub ? applyCarriedExclusions(projected, carry.stub) : projected
  // Manual targeting is one play, not a fresh research decision. Do not resurrect
  // dismissed exact targets or silently launch against the changed scope.
  const target = (p: NonNullable<typeof icp>) => {
    const { summary, who, where, country, industries, signals, sizes, exclude, window_days, language } = p
    return { query, summary, who, where, country, industries, signals, sizes, exclude, window_days, language }
  }
  if (manualTarget && icp && effective && JSON.stringify(target(icp)) !== JSON.stringify(target(effective))) {
    return NextResponse.json({ error: 'target_review_conflict', message: 'A target for this search conflicts with a previously dismissed research decision. Choose another target or update the saved research decision first. Nothing started.' }, { status: 409 })
  }
  // Validate explicit Add/Dismiss events against the submitted review fields,
  // before a new query replaces positive targeting. Projection is not a review.
  let decisions: ReturnType<typeof decisionRows>
  try { decisions = decisionRows(body?.research_decisions, reviewedProfile?.research, { tenant: user.tenantId, actor: user.actorId, job: '', now: Date.now() }, reviewedProfile ?? undefined) }
  catch { return NextResponse.json({ error: 'invalid_research_decisions' }, { status: 400 }) }
  const sized = effective ? budgetedIcp(effective) : null
  if (sized && !sized.ok) return NextResponse.json(sized.reason === 'holds_too_large' ? { error: 'holds_too_large', message: 'This profile leaves no room to keep the decisions you have not finished reviewing, so nothing was saved or started. Shorten the profile a little.' } : { error: 'profile_too_large', message: 'The profile is too large to store whole. Shorten it a little - nothing was truncated silently.' }, { status: 400 })

  let websiteApproval: ReturnType<typeof verifyWebsiteApproval> = null
  if (body?.website_approval_receipt !== undefined) {
    if (body?.reviewed === true && offerSupplied && offer && query.length >= 3 && sized?.ok) {
      try { websiteApproval = verifyWebsiteApproval(getMasterKey(), user, body.website_approval_receipt, { query, offer, icpJson: sized.json }) }
      catch (error) {
        captureError(error, { source: 'route', where: '/api/scan', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) })
        return NextResponse.json({ error: 'website_review_unavailable' }, { status: 503 })
      }
    }
    if (!websiteApproval) return NextResponse.json({ error: 'website_review_stale' }, { status: 409 })
  }

  // Optional per-run cost controls. Validated BEFORE anything is queued or counted: an explicitly supplied budget that is not
  // strictly valid is rejected, never ignored, so a caller expecting a restricted run is never widened into a full one.
  const budgetSupplied = body !== null && typeof body === 'object' && 'budget' in body
  // A first play accepts no caller-imposed budget controls; the exact native search
  // option is a separate opt-in carried in the otherwise-rejected budget envelope.
  const first5 = isFirst5RequestMode(body?.mode)
  const nativeSearch = isFirst5NativeSearchRequest(body?.mode, body?.budget)
  const companyFirst = companyFirstDiscoveryEnabled({ user_id: user.tenantId, funded_by: 'user', query }, process.env.DAZL_COMPANY_FIRST_TENANT_ID)
  const claudeOnly = !companyFirst && nativeSearch
  if (body?.mode !== undefined && !first5 && !websiteReview) return NextResponse.json({ error: 'unknown_mode' }, { status: 400 })
  if (first5 && budgetSupplied && !nativeSearch) return NextResponse.json({ error: 'invalid_budget', detail: 'mode first5 only accepts the explicit Claude Web Search option' }, { status: 400 })
  const nb = first5 ? normalizeScanBudget({ first5: true, paid_fallback: false, credit_enrichment: false }, true) : normalizeScanBudget(budgetSupplied ? body.budget : undefined, budgetSupplied)
  if (!nb.ok) return NextResponse.json({ error: 'invalid_budget', detail: nb.error }, { status: 400 })

  const runBudget = companyFirst ? markCompanyFirstBudget(nb.value) : claudeOnly ? qaClaudeOnlyBudget(nb.value, nativeSearch) : nb.value
  const db = getScanDb()
  if (claudeOnly && !strictLocalTopologySupported((await getDb()).kind)) {
    return NextResponse.json({ error: 'qa_isolation_unavailable', message: 'This deployment cannot isolate the Claude-only worker. Nothing was started.' }, { status: 503 })
  }
  // Keyless accounts fall back to the shared trial key: 3 scans per account, throttled per IP
  // per day. With no trial configured, queuing a keyless job would hang forever and burn a scan.
  const nativeKeyRefusal = () => NextResponse.json({ error: 'qa_search_requires_own_key', message: QA_NATIVE_WEB_SEARCH_OWN_KEY_MESSAGE }, { status: 409 })
  if ((nativeSearch || companyFirst) && pickVendor(db, user.tenantId) !== 'anthropic') return nativeKeyRefusal()
  let funded: 'user' | 'trial' = 'user'
  let principal: { id: string; email: string } | null = null
  const ip = clientIp(req)
  if (!hasKey(db, user.tenantId)) {
    if (nativeSearch || companyFirst) return nativeKeyRefusal()
    // The free trial belongs to the account that founded this workspace (its Google sign-in and email are what the
    // trial's abuse limits check), so only that account, acting in its own workspace, can draw on it.
    // The free trial belongs to the account that founded this workspace (its Google sign-in and email are what the
    // trial's abuse limits check), so only that account, acting in its own workspace, can draw on it. Its identity is
    // read on the server (lib/billing/trial-budget.ts trialPrincipal), never taken from the session.
    principal = await trialPrincipal(await getDb(), user)
    if (!principal) return NextResponse.json({ error: 'no_api_key' }, { status: 400 })
    const t = trialStatus(db, user.tenantId, ip)
    if (!t.funded) {
      // GetFoolish/dazl-qa#2: the two are told apart. The account's own count is final; the network's count resets tomorrow,
      // so it is a refusal with its reason (as admission's are), never "exhausted".
      // A month allowance on the answer means the count is the paid plan's included searches (lib/scan/trial.ts), which start again on the 1st.
      if (t.reason === 'account_cap' && t.allowance !== undefined) return NextResponse.json({ error: 'trial_unavailable', reason: 'plan_month_cap', used: t.used, limit: t.allowance }, { status: 402 })
      if (t.reason === 'account_cap') return NextResponse.json({ error: 'trial_exhausted', reason: 'account_cap', used: t.used }, { status: 402 })
      if (t.reason === 'ip_throttle') return NextResponse.json({ error: 'trial_unavailable', reason: 'ip_throttle' }, { status: 402 })
      return NextResponse.json({ error: 'no_api_key' }, { status: 400 })
    }
    funded = 'trial'
  }
  if (claudeOnly && query.length < 3) return NextResponse.json({ error: 'invalid_mode', message: 'Claude-only first play requires a search query. Nothing was started.' }, { status: 400 })
  if (claudeOnly && funded === 'user' && pickVendor(db, user.tenantId) !== 'anthropic') return NextResponse.json({ error: 'qa_provider_disabled', message: 'Claude-only first play is unavailable for this workspace. Nothing was started.' }, { status: 409 })
  // One scan at a time per account: a scan that is running, queued OR still enriching (contacts, people, fit) is active. The Find leads button is
  // disabled for the same reason, but this is the guard: a second paid scan must not start beside an unfinished one.
  if (countActiveJobs(db, user.tenantId) >= 1) {
    return NextResponse.json({ error: 'scan_active', message: 'A scan is still running or finishing. Wait for it to end before starting another.' }, { status: 409 })
  }
  // the plan from the shared store (the Stripe webhook writes it there); the count from where this route writes scans
  const plan = await readPlan(await getDb(), user.tenantId)
  const q = planQuota(plan, scansThisMonth(db, user.tenantId))
  // #1579: the operator's acceptance account (DAZL_TRIAL_QA_EXEMPT, lib/billing/trial-budget.ts) is not stopped by the plan's monthly
  // scan count. Only the founder acting in its own workspace (trialPrincipal); no lookup at all while the switch is unset.
  const quotaLifted = !!(process.env.DAZL_TRIAL_QA_EXEMPT ?? '').trim() && trialQaExempt((principal ?? await trialPrincipal(await getDb(), user))?.email ?? '')
  if (!q.allowed && !quotaLifted) {
    return NextResponse.json({ error: 'quota_exceeded', plan: q.plan, used: q.used, limit: q.limit }, { status: 402 })
  }
  // Refusals that run nothing (over budget, stale estimate) come BEFORE any trial reservation: a refused request must not consume a keyless trial attempt or budget.
  // The price estimate and the hard cap come from one function. A run whose expected model cost is already above the limit left is
  // refused with what to change (402 over_budget); a client that confirmed an estimate sends its ack, and a different current
  // estimate (limit, mode or key changed since) is returned for a fresh confirmation (409 estimate_changed). No paid call happens here.
  const estDb = await getDb()
  const est = await estimateForBody(websiteReview ? { ...body, mode: undefined } : body, { db: estDb, tenantId: user.tenantId, hasOwnKey: funded === 'user', model: funded === 'user' ? await keyedModel(estDb, user.tenantId) : null, enrichmentVendors: (await connectorStatus(estDb, user.tenantId).catch(() => [])).filter(c => c.enabled).map(c => c.connector) })
  // #1319: an unreadable per-scan cap refuses every paid call of the run (spend-cap.ts), so no run starts
  if (!est.ok && est.error === 'spend_config_invalid') return NextResponse.json({ error: est.error, detail: est.detail }, { status: est.status })
  if ((claudeOnly || companyFirst || websiteApproval) && !est.ok) return NextResponse.json({ error: est.error, detail: est.detail, message: est.message }, { status: est.status })
  if (est.ok) {
    if (websiteApproval && typeof body?.estimate_ack !== 'string') return NextResponse.json({ error: 'estimate_changed', estimate: est.estimate }, { status: 409 })
    if (est.estimate.verdict.reason === 'budget_unknown') return NextResponse.json({ error: 'budget_unknown', message: est.estimate.verdict.message, estimate: est.estimate }, { status: 503, headers: { 'Retry-After': '30' } })
    if (est.estimate.verdict.reason === 'accounting_unsettled') return NextResponse.json({ error: 'accounting_unsettled', message: est.estimate.verdict.message, estimate: est.estimate }, { status: 409 })
    if (est.estimate.verdict.reason === 'model_unpriced') return NextResponse.json({ error: 'model_unpriced', message: est.estimate.verdict.message, change: est.estimate.verdict.change, estimate: est.estimate }, { status: 422 })
    if (!est.estimate.verdict.ok) return NextResponse.json({ error: 'over_budget', message: est.estimate.verdict.message, change: est.estimate.verdict.change, estimate: est.estimate }, { status: 402 })
    if (typeof body?.estimate_ack === 'string' && body.estimate_ack !== est.estimate.ack) return NextResponse.json({ error: 'estimate_changed', estimate: est.estimate }, { status: 409 })
  }
  // A trial scan runs on dazl's own key: it must also fit dazl's daily trial budget and abuse limits
  // (lib/billing/trial-budget.ts). Checked last, so a refused request above never holds a reservation.
  let reservation: string | null = null
  let job_id: string | null = null
  let refused = null as Response | null
  let releaseLocalSlot: (() => void) | null = null
  if (funded === 'trial') {
    const a = principal ? await admitTrialScan(await getDb(), principal, { includedPlan: true }) : { ok: false as const, reason: 'not_configured' as const }
    if (!a.ok) return NextResponse.json({ error: 'trial_unavailable', reason: a.reason }, { status: 402 })
    reservation = a.reservation
  }
  // From here a reservation exists with no job: any throw before the job is linked releases it, so an error can never leave an attempt and budget consumed with no run.
  try {
    let launched: Job | null = null
    if (claudeOnly) {
      releaseLocalSlot = await reserveStrictLocalSlot(await getDb())
      if (!releaseLocalSlot) {
        refused = NextResponse.json({ error: 'qa_local_busy', message: 'The Claude-only worker is busy. Nothing was started.' }, { status: 503 })
        throw new AdmissionRefused()
      }
      const release = releaseLocalSlot
      after(async () => {
        const job = launched
        launched = null
        try { if (job) await runStrictLocalJob(db, job) }
        finally { release() }
      })
    }
    const sel = body?.sources ? normalizeSources(body.sources) : null
    // The job id is fixed FIRST and the trial reservation is linked to it BEFORE the job exists; then the job, its estimate, its funding mark and the trial count are written in ONE
    // transaction. So there is never a pending job that a background worker could claim without its estimate / funding / trial count, and a failure at any step rolls the job back entirely and
    // releases the reservation: no partial job, no consumed attempt.
    job_id = randomBytes(12).toString('hex')
    if (reservation) await linkTrialReservation(await getDb(), user.tenantId, reservation, job_id)
    const jid = job_id
    // The checks above are a fast, early answer; THIS is the admission fence (#913). Several awaits separate them from the insert,
    // so two requests could both pass. The active-scan and monthly-quota checks are repeated inside the same write transaction
    // that creates the job, taken IMMEDIATE so it holds the database write lock from its first statement: concurrent requests in
    // this process or in another process sharing the store serialize here, and exactly one sees the slot free. A refusal throws
    // before any write, so no job, no trial count, and (below) the linked reservation is released.
    // Keep the legacy scan writers on the same SQLite connection while the
    // scan store is being ported. The Db adapter owns the admission transaction.
    const admission = await admitScan(sqliteDb(db), user.tenantId, {
      plan,
      quotaLifted,
      check() {
        if ((nativeSearch || companyFirst) && pickVendor(db, user.tenantId) !== 'anthropic') { refused = nativeKeyRefusal(); throw new AdmissionRefused() }
        if (countActiveJobs(db, user.tenantId) >= 1) { refused = NextResponse.json({ error: 'scan_active', message: 'A scan is still running or finishing. Wait for it to end before starting another.' }, { status: 409 }); throw new AdmissionRefused() }
      },
    }, function* (t) {
      // Inside the write lock, before any write: a start with this key that committed since the lookup above (and may have
      // ended already, so nothing is active) is answered with its job. This is what makes two racing starts one search.
      const nowS = Math.floor(Date.now() / 1000) // one clock reading for the lookup and the expiry clear
      if (operation) {
        const again = operation.answer(yield* startedOperationTx(t, user.tenantId, operation.key, operation.hash, nowS))
        if (again) { refused = again; throw new AdmissionRefused() }
      }
      if (query.length >= 3) {
        const snapshot = completeOffer(recordedOffer)
        // Previously admitted short positioning is valid as a seller snapshot, below the offer field's review minimum.
        const sellerSnapshot = snapshot ? seller : recordedOffer ?? seller
        createQueryJob(db, user.tenantId, { id: jid, query, icp: sized ? sized.json : carry.stub, sources: sel ? JSON.stringify(sel) : null, seller: sellerSnapshot, offer: offer || null, inheritedOffer: snapshot, runBudget, icpReviewed: body?.reviewed === true, icpFromQuery: fromQuery, icpRetained: retained })
      }
      else createJob(db, user.tenantId, { id: jid, business_name, industry, location }, runBudget)
      // #2326. Rolled back with a refused admission. An idempotent repeat
      // returns the original job without restarting its clock.
      yield* t.run('UPDATE scan_jobs SET search_accepted_at = created_at WHERE user_id = ? AND id = ?', [user.tenantId, jid])
      // A release that is not the live one keeps the searches it is asked for: tagged with its build in this same
      // transaction, so the live release never sees an untagged copy to claim (lib/ops/release-role.ts).
      const reserved = runOnTag()
      if (reserved) db.prepare('UPDATE scan_jobs SET run_on = ? WHERE id = ? AND user_id = ?').run(reserved, jid, user.tenantId)
      if (operation) yield* bindOperationKey(t, user.tenantId, jid, operation.key, operation.hash, nowS)
      if (websiteApproval && !recordQueuedWebsiteApproval(db, websiteApproval, jid)) {
        refused = NextResponse.json({ error: 'website_review_stale' }, { status: 409 })
        throw new AdmissionRefused()
      }
      // Rebuild IDs with the committed job anchor; no lossy profile projection can drop the source decisions.
      if (decisions.length) captureSellerDecisions(db, decisionRows(body.research_decisions, reviewedProfile!.research, { tenant: user.tenantId, actor: user.actorId, job: jid, now: Date.now() }, reviewedProfile ?? undefined))
      // Kept with the job so the finished scan can show actual against what was confirmed.
      if (est.ok) db.prepare('UPDATE scan_jobs SET estimate = ? WHERE id = ?').run(JSON.stringify({ total: est.estimate.total, rows: est.estimate.rows, payer: est.estimate.payer, cap: est.estimate.cap, ack: est.estimate.ack, ...(est.estimate.trial_scan_cap_usd ? { trial_scan_cap_usd: est.estimate.trial_scan_cap_usd } : {}) }), jid)
      if (funded === 'trial') {
        db.prepare("UPDATE scan_jobs SET funded_by = 'trial' WHERE id = ?").run(jid)
        recordTrialScan(db, user.tenantId, jid, ip)
      }
      return claudeOnly ? pinAdmittedStrictJob(db, user.tenantId, jid, runBudget) : null
    })
    if (!admission.ok) {
      const { quota } = admission
      refused = NextResponse.json({ error: 'quota_exceeded', plan: quota.plan, used: quota.used, limit: quota.limit }, { status: 402 })
      throw new AdmissionRefused()
    }
    launched = admission.value
    // What you sell, typed for this search, becomes the business profile's line (lib/scan/typed-offer.ts). After admission, and never failing the search.
    if (!isHistoricalSearch(req) && offerSupplied && offer && !denied(user, 'configure')) await saveTypedOffer(await getDb(), user.tenantId, offer).catch(e => captureError(e, { source: 'route', where: '/api/scan', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) }))
    void searchStarted(getDb(), user.tenantId, jid, funded === 'trial') // #1616: never rejects, never awaited
    if (claudeOnly) return NextResponse.json({ job_id, provider_policy: QA_CLAUDE_ONLY, execution: QA_LOCAL_EXECUTION, ...(nativeSearch ? { web_search_policy: QA_NATIVE_WEB_SEARCH_POLICY } : {}), ...(manualTarget && sized?.ok ? { accepted_target: target(sized.icp) } : {}) }, { status: 202 })
    after(() => kickRunner(db))
    if (companyFirst) return NextResponse.json({ job_id, discovery_source: 'company_first_v1', execution: 'queued', ...(nativeSearch ? { web_search_policy: QA_NATIVE_WEB_SEARCH_POLICY } : {}), ...(manualTarget && sized?.ok ? { accepted_target: target(sized.icp) } : {}) }, { status: 202 })
    // A supplied budget is answered with exactly which paid surfaces it allows or refuses and what the limit is NOT.
    return NextResponse.json(nb.budget ? { job_id, budget: describeRunBudget(nb.budget, { firstPlayPeopleSearches: peopleSearchEnabled() ? firstPlayPeopleCap() : 0, firstPlayLead: tinyfishEnabled() ? effectiveFirstPlayLeadCaps(firstPlayLeadCaps(), tinyfishLimits()) : { searches: 0, fetches: 0 }, trial: funded === 'trial' }) } : { job_id }, { status: 202 })
  } catch (e) {
    releaseLocalSlot?.()
    if (reservation) await releaseTrialReservation(await getDb(), user.tenantId, reservation, job_id ?? undefined).catch(() => { /* stays at its full reserve (never less than it could spend) */ })
    if (e instanceof AdmissionRefused && refused) return refused
    throw e

  }
}

class AdmissionRefused extends Error {}
