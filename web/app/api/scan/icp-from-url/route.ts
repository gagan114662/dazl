import { getMasterKey } from '@/lib/secrets'
import { issueWebsiteDraftReceipt } from '@/lib/scan/website-profile-provenance'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { recallSellerDecisions, siteKey } from '@/lib/scan/intelligence'
import { sqliteDb } from '@/lib/db/client'
import { NextRequest, NextResponse } from 'next/server'
import { sameOriginJson } from '@/lib/same-origin'
import { clientIp, rateLimit } from '@/lib/rate-limit'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { admitTrialSiteRead } from '@/lib/scan/trial-site-read'
import { trialPrincipal } from '@/lib/billing/trial-budget'
import { hasKey } from '@/lib/llm/key-store'
import { DRAFT_UNREADABLE_COPY, PROVIDER_FAILED_COPY } from '@/lib/error-copy'
import { icpFromWebsite } from '@/lib/scan/icp-from-site'
import { INTRODUCTION_MAX } from '@/lib/offer-line'
import { latestQueryJob } from '@/lib/scan/store'
import { denied } from '@/lib/workspace-access'
import { audit } from '@/lib/audit-route'
import { DESCRIPTION_ACTION, SITE_READ_ACTION, siteReadOutcome } from '@/lib/scan/activation'
import { SEARCH_WORKSPACE_HEADER } from '@/lib/search-entry'

// Turns the user's own homepage into an editable ICP draft (returned, never saved).
// Tight rate limit: it fetches an arbitrary URL server-side and makes an LLM call. Without the user's own key the call
// may run on the trial key, admitted per read and bounded (lib/scan/trial-site-read.ts); a refusal there never hides the
// free read - the page gets the extracted facts with the reason and the manual path (#409). The trial is the workspace
// founder's own account, read on the server and only while that account acts (lib/billing/trial-budget.ts
// trialPrincipal), as for scans: another member's email or Google sign-in never makes a workspace eligible.
export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const rl = (await rateLimit(`icpurl:${user.tenantId}`, 5, 60 * 60 * 1000))
  if (!rl.ok) return NextResponse.json({ error: 'Too many requests. Try again later.' }, { status: 429, headers: { 'Retry-After': String(rl.retryAfterS) } })
  const body = await req.json().catch(() => null)
  const typed = body && typeof body === 'object' && 'description' in body
  const description = typeof body?.description === 'string' ? body.description.replace(/\s+/g, ' ').trim() : ''
  if (typed && ('url' in body || description.length < 3 || description.length > INTRODUCTION_MAX)) return NextResponse.json({ error: 'invalid' }, { status: 400 })
  let url = typeof body?.url === 'string' ? body.url.trim().slice(0, 300) : ''
  if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`
  // #409: a read that stops before the page is fetched is recorded too (path 'none'), so a bad address or unreadable saved
  // targeting shows up as a drop-off with its reason. Only after the route's own 5-per-hour limit, so a looping client can
  // never turn refusals into unbounded audit writes (a rate-limited press is not recorded).
  const notRead = (reason: string) => audit(user, req, { action: SITE_READ_ACTION, resource: 'website', summary: { path: 'none', result: 'error', reason }, decision: 'denied' })
  if (!typed && (url.length < 5 || !siteKey(url))) { await notRead('invalid'); return NextResponse.json({ error: 'invalid' }, { status: 400 }) }
  // Prior research carries the answered-question binding and reviewed corrections into a recrawl (#379) - only for
  // the SAME site (double-guard on the submitted URL's host; buildResearch re-checks against the fetched final URL).
  let prior = null
  if (!typed) try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    const prev = latestQueryJob(getScanDb(), user.tenantId)
    let pj: unknown = null; try { pj = prev?.icp ? JSON.parse(prev.icp) : null } catch { pj = null }
    const pr = pj && typeof pj === 'object' ? (pj as { research?: { site?: unknown } | null }).research : null
    prior = pr && typeof pr === 'object' && pr.site === host ? (pr as never) : null
  } catch { prior = null }
  // Scan admission still owns the SQLite store, even in mixed mode. Read the SAME authoritative store;
  // do not read an empty PG ledger while scans continue to write SQLite. The core also runs on Db/PG.
  // A failed recall is not empty memory: refuse before any fetch/model call so corrections cannot silently vanish.
  let decisions
  try { if (!typed) decisions = await recallSellerDecisions(sqliteDb(getScanDb()), user.tenantId, url) }
  catch (e) {
    captureError(e, { source: 'route', where: '/api/scan/icp-from-url', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) })
    await notRead('intelligence_unavailable')
    return NextResponse.json({ error: 'intelligence_unavailable', message: 'Saved targeting decisions could not be read. Try again before generating a new profile.' }, { status: 503 })
  }
  if (decisions?.trace.truncated) {
    await notRead('intelligence_capacity')
    return NextResponse.json({ error: 'intelligence_capacity', message: 'Saved targeting exceeds the safe recall window. No new profile was generated; use your existing reviewed profile.' }, { status: 409 })
  }
  // Without a key of its own, the workspace's trial principal is read BEFORE any fetch (cheap, counts nothing): a member,
  // a team workspace or a workspace without its founder's row has no trial path, so the read is the free one. The
  // admission itself (eligibility, counters, wallet) still runs only after the page was fetched and found readable.
  const db = getScanDb()
  const keyed = hasKey(db, user.tenantId)
  const principal = keyed ? null : await trialPrincipal(await getDb(), user)
  const trial = principal ? (() => getDb().then(d => admitTrialSiteRead(d, principal, clientIp(req)))) : undefined
  // A member, a team workspace or a workspace without its founder's row has no trial path. The free read still
  // answers - it needs no key and no one's money - with the reason the funded read was never tried.
  const ineligible = !keyed && !principal
  // #409 time-to-value and drop-off (lib/scan/activation.ts): every read that got this far is recorded with the path it
  // took, its result and its reason - a refusal or an error included - before the answer goes back. A failed record is
  // reported (lib/audit-route.ts) and never changes the answer; a read that throws is recorded as an error and rethrown.
  const recordRead = (o: unknown) => {
    const r = siteReadOutcome(o, { keyed, ineligible })
    return audit(user, req, { action: typed ? DESCRIPTION_ACTION : SITE_READ_ACTION, resource: typed ? 'description' : 'website', summary: { ...r }, decision: r.result === 'error' ? 'denied' : 'allowed' })
  }
  let out: Awaited<ReturnType<typeof icpFromWebsite>>
  try { out = await icpFromWebsite(db, user.tenantId, typed ? { description } : url, { prior, decisions, ...(trial ? { trial } : {}) }) }
  catch (e) { await recordRead({ error: 'exception' }); throw e }
  // A description alone supplies no independent site facts. Record the same refusal the customer sees.
  if (typed && 'free' in out) {
    const refusal = { error: 'draft_unavailable', ...('trial' in out && out.trial ? { trial: out.trial } : {}) }
    await recordRead(refusal)
    return NextResponse.json(refusal, { status: 503 })
  }
  await recordRead(out)
  if ('error' in out) {
    if (out.error === 'spend_limit') return NextResponse.json({ error: 'spend_limit', message: 'Your workspace AI spend limit for today or this month is reached, so nothing was generated and nothing was charged.' }, { status: 429 })
    if (out.error === 'model_unpriced') return NextResponse.json({ error: 'model_unpriced', message: 'The AI model configured for this workspace has no price bound, so the read was refused before it ran. Nothing was charged.' }, { status: 503 })
    if (out.error === 'accounting_pending') return NextResponse.json({ error: 'accounting_pending', message: 'The cost of an AI call could not be recorded, so paid generation is paused until that record settles. A recent call - possibly this request - may still be billed.' }, { status: 503 })
    if (out.error === 'spend_unavailable') return NextResponse.json({ error: 'spend_unavailable', message: 'Your spend budget could not be checked just now, so nothing was generated and nothing was charged. Try again shortly.' }, { status: 503 })
    if (out.error === 'draft_unreadable') return NextResponse.json({ error: 'draft_unreadable', ...(out.reason ? { reason: out.reason } : {}), message: DRAFT_UNREADABLE_COPY }, { status: 502 })
    if (out.error === 'provider_failed') return NextResponse.json({ error: 'provider_failed', message: PROVIDER_FAILED_COPY }, { status: 502 })
    const status = out.error === 'no_api_key' || out.error === 'key_unreadable' || out.error === 'invalid' || out.error === 'not_public' ? 400
      : out.error === 'js_only' || out.error === 'not_html' ? 422 : 502
    return NextResponse.json({ error: out.error, ...('trial' in out && out.trial ? { trial: out.trial } : {}) }, { status })
  }
  const headers = { [SEARCH_WORKSPACE_HEADER]: user.tenantId }
  if (typed && 'icp' in out) {
    return NextResponse.json({ icp: out.icp, sells: out.sells }, { headers })
  }
  let draftReceipt: string | null = null
  if ('icp' in out && out.icp.research && siteKey(out.source) === siteKey(out.icp.research.site)) {
    try { draftReceipt = issueWebsiteDraftReceipt(getMasterKey(), user, out.source) } catch { /* no receipt without signing configuration */ }
  }
  return NextResponse.json({ ...out, ...(draftReceipt ? { website_draft_receipt: draftReceipt } : {}), ...(ineligible && 'free' in out && !('trial' in out) ? { trial: 'workspace_not_eligible' } : {}), intelligence: decisions?.trace }, { headers })
}
