import { NextRequest, NextResponse } from 'next/server'
import { clientIp } from '@/lib/rate-limit'
import { readHasKey } from '@/lib/llm/key-store'
import { requireUser } from '@/lib/scan/service'
import { historyTotals } from '@/lib/scan/history-jobs'
import { getDb } from '@/lib/db/client'
import { readBillingStatus, readScanQuota } from '@/lib/plans'
import { TRIAL_SCANS_PER_ACCOUNT, readTrialStatus } from '@/lib/scan/trial'
import { billingAvailable } from '@/lib/beta'
import { can } from '@/lib/workspaces'
import { trialPrincipal, trialQaExemptAccount, trialRefusal } from '@/lib/billing/trial-budget'
import { scheduledTrialPreview } from '@/lib/play-funding'
import { hermesSearchEnabled } from '@/lib/search/hermes-search'
import { subscriptionLink } from '@/lib/llm/subscription-provider'
import { readPlanInterest } from '@/lib/plan-interest'

export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const db = await getDb()
  const q = await readScanQuota(db, user.tenantId)
  // Trial state only matters to accounts without their own key; everyone else gets null.
  const keyed = await readHasKey(db, user.tenantId)
  // The trial is the founder's own (lib/billing/trial-budget.ts trialPrincipal): another member of the workspace, or a
  // workspace without a trial principal, has none.
  const principal = keyed ? null : await trialPrincipal(db, user)
  const t = !principal ? null : await readTrialStatus(db, principal.id, clientIp(req))
  // The free-scans counter: what is left of the account's trial scans, and, when one would not run now, why (the
  // account or network caps of lib/scan/trial.ts, or dazl's trial budget and abuse limits, lib/billing/trial-budget.ts).
  const blocked = !t ? null : !t.funded ? t.reason ?? null : await trialRefusal(db, principal!)
  // used: the account's real count from the trial store, so the counter never shows a full allowance after a search (#1704).
  // exempt: the QA acceptance account (#1579), whose remaining never moves; the counter says so instead.
  const exempt = !t || t.reason === 'not_configured' ? false : await trialQaExemptAccount(db, principal!.id)
  const { finished } = await historyTotals(db, user.tenantId)
  // GetFoolish/dazl-qa#2 (owner decision 2026-12-08): whether this account already asked to be told when plans open,
  // and the address the box names (the account's current one, which is the one that will be mailed), so the page
  // needs no second request
  const interest = await readPlanInterest(db, user.actorId)
  const scheduledWatch = req.nextUrl?.searchParams.get('scheduled_watch') ?? ''
  const scheduledTrial = !keyed && /^[0-9a-f]{24}$/.test(scheduledWatch)
    ? await scheduledTrialPreview(db, user.tenantId, scheduledWatch) : null
  const scheduledModel = hermesSearchEnabled() ? (subscriptionLink() ? 'subscription' : 'unavailable') : 'provider'
  return NextResponse.json({
    finished_searches: finished,
    scheduled_model: scheduledModel, scheduled_trial: scheduledTrial,
    preview_now: Math.floor(Date.now() / 1000),
    // GetFoolish/dazl-qa#2: whether a plan can be bought (lib/beta.ts), so no page words a refusal around one that cannot
    billing_available: billingAvailable(),
    can_manage_billing: can(user.role, 'billing'),
    plan_interest: interest !== null, plan_interest_email: user.email,
    plan: q.plan, scans_used: q.used, scan_limit: q.limit, has_key: keyed,
    billing_status: await readBillingStatus(db, user.tenantId), // e.g. past_due after a failed payment while Stripe retries (still Pro)
    // A paid plan's included searches (lib/scan/trial.ts: an allowance on the answer): the count is the month's, and a used-up
    // month says so instead of "free searches used".
    trial: t ? { funded: t.funded && blocked === null, remaining: t.remaining, used: t.used, exempt, cap: t.allowance ?? TRIAL_SCANS_PER_ACCOUNT, blocked: blocked === 'account_cap' && t.allowance !== undefined ? 'plan_month_cap' : blocked } : null,
  })
}
