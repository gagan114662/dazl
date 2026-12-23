import { runSequences } from '@/lib/outreach/sequences'
import { after, NextRequest, NextResponse } from 'next/server'
import { timingSafeEqual } from 'node:crypto'
import { getScanDb } from '@/lib/scan/service'
import { READ_CONSENT_VERSION } from '@/lib/outreach/replies'
import { syncMailboxReplies } from '@/lib/email/imap-monitor'
import { imapReadTenants } from '@/lib/outreach/mailbox'
import { runFollowups } from '@/lib/outreach/followups'
import { drainFirstTouch, runAutopilot } from '@/lib/outreach/autopilot'
import { runDueWatches } from '@/lib/watch'
import { collectMonitorResults, runDueMonitors } from '@/lib/monitors'
import { repeatFirstPlays } from '@/lib/play-repeat'
import { sendPlayRunMails } from '@/lib/play-mail'
import { sendWorkspaceStallAlerts } from '@/lib/ops/workspace-stalls'
import { kickRunner } from '@/lib/scan/runner'
import { sharedScanQueue } from '@/lib/queue/scan-claimer'
import { getDb, type Tx } from '@/lib/db/client'
import { LeaseLost, StaleLeaseWrite, tryLease } from '@/lib/shared/lease'
import type { Lease } from '@/lib/shared/lease'
import { dueTenants, runIndexChecks } from '@/lib/seo/indexing'
import { reapAccountHistory } from '@/lib/account-retention'
import { retryAccountMail } from '@/lib/account-mail'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { DRAIN_HOLD_REASONS, classifySync, classifyWork, finishRun, migrateSchedulerRuns, recordProgress, startRun, type Kind, type Outcome } from '@/lib/ops/scheduler-runs'
import { purgeExpiredTraces } from '@/lib/evals/capture'
import { auditRetention, purgeAudit } from '@/lib/audit'
import { purgeOnboardingAudit, redactOnboardingAuditDetails } from '@/lib/outreach/onboarding-policy'
import { purgeFirstPartyRetention } from '@/lib/signals/first-party'
import { rejectGoneProof } from '@/lib/proof-backfill'

// Called by a scheduler (cron or a systemd timer) with AUTOPILOT_TICK_SECRET. Reads replies and sends due
// follow-ups for tenants who turned both on, and runs autopilot's first touches (held drafts due again, then new
// verified leads) for tenants with autopilot on. Without the secret configured the route does not exist.
export async function POST(req: NextRequest) {
  const secret = process.env.AUTOPILOT_TICK_SECRET
  const got = req.headers.get('authorization') ?? ''
  const want = `Bearer ${secret}`
  if (!secret || got.length !== want.length || !timingSafeEqual(Buffer.from(got), Buffer.from(want))) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  // One tick at a time across app instances: a scheduler that fires twice, or on two instances, gets `skipped`. The tick's
  // work writes only through the lease's fenced view of the store (lib/shared/lease.ts): if this tick loses the lease
  // (paused, cut off, expired) and another takes over, every write this one still attempts is refused. A crashed holder
  // blocks ticks for at most TICK_LEASE.ttlMs.
  const lease = await tryLease(await getDb(), 'internal-tick', TICK_LEASE)
  if (!lease) return NextResponse.json({ ok: true, skipped: 'another tick is running' })
  // Heartbeat (lib/ops/scheduler-runs.ts): the run is recorded before any work, outside the lease's fence, so a tick
  // that dies leaves a 'running' row that reads as crashed once it outlives the lease, and one that loses the lease
  // still records why it stopped.
  const raw = getScanDb()
  migrateSchedulerRuns(raw)
  const runId = await startRun(raw, lease)
  try {
    return await tick(lease, runId, requestIdOf(req))
  } catch (e) {
    if (e instanceof LeaseLost || e instanceof StaleLeaseWrite) { await finishRun(raw, runId, 'lease_lost', e); captureError(e, { source: 'worker', where: 'tick', requestId: requestIdOf(req) }); return NextResponse.json({ ok: false, stopped: 'lease_lost' }) }
    await finishRun(raw, runId, 'failed', e)
    throw e
  } finally {
    await lease.release().catch(() => {})
  }
}

// Heartbeat every ~6.7 min (default (ttl - budget) / 3); keep() refuses a new step with under 10 min of confirmed lease.
const TICK_LEASE = { ttlMs: 30 * 60 * 1000, stepBudgetMs: 10 * 60 * 1000 }

async function tick(lease: Lease, runId: string, requestId?: string) {
  const raw = getScanDb()
  const db = lease.fenceSqlite(raw)
  // A refused write means this tick lost the lease: stop, never carry on with the next tenant.
  const fenced = (e: unknown) => { if (e instanceof StaleLeaseWrite) throw e }
  // Progress per tenant and kind of work, recorded only after the work returned (its writes passed the fence). The
  // workers report refusals as a result, not an exception, so what came back is classified (lib/ops/scheduler-runs.ts):
  // success, a hold (the tenant's own configuration or idle state) or a failure. Only failures make the run partial.
  let failures = 0, holds = 0
  const progress = async (tenant: string, kind: Kind, o: Outcome) => { if (o.outcome === 'failure') failures++; else if (o.outcome === 'hold') holds++; await recordProgress(raw, runId, tenant, kind, o) }
  const failed = (e: unknown): Outcome => ({ outcome: 'failure', error: e })
  // Sending follow-ups stays gated on the send-side switches (autopilot on, not paused, follow-ups on).
  const sendTenants = db.prepare('SELECT s.tenant_id, u.business_name FROM autopilot_settings s JOIN users u ON u.id = s.tenant_id WHERE s.enabled = 1 AND s.paused = 0 AND s.followups_enabled = 1').all() as { tenant_id: string; business_name: string | null }[]
  const sendSet = new Map(sendTenants.map(t => [t.tenant_id, t.business_name] as const))
  // First-touch work (backlog drain + new leads) needs only autopilot on and unpaused; the follow-ups switch is
  // irrelevant to it. Consent, warmup and offer authority are re-checked inside the workers themselves.
  const firstTouchTenants = db.prepare('SELECT s.tenant_id, u.business_name FROM autopilot_settings s JOIN users u ON u.id = s.tenant_id WHERE s.enabled = 1 AND s.paused = 0').all() as { tenant_id: string; business_name: string | null }[]
  const firstTouchSet = new Map(firstTouchTenants.map(t => [t.tenant_id, t.business_name] as const))
  // Reading replies, opt-outs and bounces is authorized by READ consent plus an active read-granted mailbox - never by
  // permission to send. A first-touch-only, paused or follow-ups-off account still gets its safety ingest; a revoked
  // consent or a missing/inactive/read-less mailbox is never selected (syncReplies re-checks the same gates, so a
  // race between this read and a revocation still ends before any provider call).
  const readTenants = db.prepare("SELECT c.tenant_id FROM mail_read_consent c JOIN gmail_accounts g ON g.tenant_id = c.tenant_id WHERE c.version = ? AND g.read_granted = 1 AND g.status = 'active'").all(READ_CONSENT_VERSION) as { tenant_id: string }[]
  // #2122: a workspace whose own mailbox (app password) has an incoming server saved is read over IMAP behind the same
  // read consent (lib/email/imap-monitor.ts); syncMailboxReplies runs Gmail's reply sync unchanged for everyone else.
  const all = [...new Set([...sendSet.keys(), ...firstTouchSet.keys(), ...readTenants.map(t => t.tenant_id), ...imapReadTenants(db)])]
  let done = 0
  let firstTouches = 0
  for (const tenantId of all) {
    await lease.keep()
    let stage: 'reply_sync' | 'followups' | 'first_touch' = 'reply_sync'
    try {
      const sync = classifySync(await syncMailboxReplies(db, tenantId))
      await progress(tenantId, 'reply_sync', sync)
      if (sync.outcome === 'failure') continue
      if (!sendSet.has(tenantId) && !firstTouchSet.has(tenantId)) { done++; continue } // read-only tenant: replies ingested; nothing to send
      if (sendSet.has(tenantId)) {
        stage = 'followups'
        const f = classifyWork(await runFollowups(db, tenantId, sendSet.get(tenantId) ?? ''))
        await progress(tenantId, 'followups', f)
        if (f.outcome === 'failure') continue
      }
      if (firstTouchSet.has(tenantId)) {
        // Drain due held drafts, then pick up new leads: first touches restart without waiting for a new scan.
        // Drain and discovery are one kind of scheduled work ('first_touch'); a drain failure skips discovery (its
        // sends are the riskier half), and a reply/follow-up failure skips the tenant's first touches this tick:
        // the tick's per-tenant failure accounting is the released contract (one refusal, one failure), so the two
        // passes stay inside this loop rather than a parallel one that would double-count a switched-off tenant.
        // drainFirstTouch covers legacy holds recorded on the message row (including #522's reply_sync_stale holds;
        // disjoint selectors from autopilot_work, so no double send); runAutopilot drains held work rows and new
        // verified leads (#448). Every send runs within every autopilot and send check; the lease is kept alive
        // between its messages.
        stage = 'first_touch'
        // #1666: the drain's own holds (Gmail to connect or reconnect, the tenant's switch) are holds here too, as for runAutopilot below
        const dr = classifyWork(await drainFirstTouch(db, tenantId, { businessName: firstTouchSet.get(tenantId) ?? '' }), DRAIN_HOLD_REASONS)
        await progress(tenantId, 'first_touch', dr)
        if (dr.outcome === 'failure') continue
        const ap = await runAutopilot(db, tenantId, firstTouchSet.get(tenantId) ?? '', { keep: () => lease.keep() })
        firstTouches += ap.sent
        await progress(tenantId, 'first_touch', classifyWork(ap, DRAIN_HOLD_REASONS))
        if (ap.stopped !== undefined && !DRAIN_HOLD_REASONS.has(ap.stopped)) continue
      }
      done++
    } catch (e) { fenced(e); await progress(tenantId, stage, failed(e)); captureError(e, { source: 'worker', where: 'tick:replies', tenantId, requestId }) }
  }
  let sequences = 0
  // The account's business name, as runAutopilot is given it: an auto-enrolled set's claims fingerprint includes it
  // (#414), so passing anything else would stop every such set as claims_changed before its first due step.
  for (const t of db.prepare("SELECT DISTINCT s.tenant_id, u.business_name FROM sequences s LEFT JOIN users u ON u.id = s.tenant_id WHERE s.status IN ('approved','active')").all() as { tenant_id: string; business_name: string | null }[]) {
    await lease.keep()
    try { const r = await runSequences(db,t.tenant_id,t.business_name ?? ''); sequences += r.sent; await progress(t.tenant_id, 'sequences', classifyWork(r)) } catch (e) { fenced(e); await progress(t.tenant_id, 'sequences', failed(e)); captureError(e, { source: 'worker', where: 'tick:sequences', tenantId: t.tenant_id, requestId }) }
  }
  await lease.keep()
  // Watches and monitors are on the Db layer: each of their transactions takes the lease's fence first.
  const shared = await getDb()
  const fence = (t: Tx) => lease.fence(t)
  // #2324 Only committed, unclaimed intents and definite temporary refusals are eligible.
  await lease.keep()
  try { await retryAccountMail(shared, { fence }) } catch (e) { fenced(e); captureError(new Error('Account mail recovery unavailable'), { source: 'worker', where: 'tick:account-mail', requestId }) }
  // #1042: a new account's first play gets its weekly repeat (lib/play-repeat.ts) before the due watches are read, so
  // nothing about it runs early: its first scheduled run is a week after the play finished. Best-effort per account.
  let firstPlayRepeats = 0
  // Launch check #1571: a first search no longer starts repeating by itself (it ran again daily without the person asking and used up
  // their free trial searches). A search repeats only when the person saves it as a play. The operator can turn enrolment back on with DAZL_FIRST_PLAY_REPEAT=1.
  if (process.env.DAZL_FIRST_PLAY_REPEAT === '1') try { firstPlayRepeats = (await repeatFirstPlays(shared, { fence })).length } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:first-play-repeat', requestId }) }
  const watches = await runDueWatches(shared, { fence })
  // The scan runner works outside the tick's lease (its own claims), so it gets the raw handle.
  if (watches.ran > 0) after(() => kickRunner(raw))
  // Continuous monitoring: queue due monitors as ordinary scans, then fold finished runs into
  // per-monitor new-lead counts. Monitor jobs respect the same quota and pipeline as manual scans.
  const monitorJobs = await runDueMonitors(shared, { fence })
  if (monitorJobs.length > 0) after(() => kickRunner(raw))
  // With the shared scan queue switched on (DAZL_SCAN_SHARED_QUEUE=1, #355) every tick also kicks, so a scan whose
  // worker died or whose retry backoff has passed is claimed again within one tick. Off (the default), unchanged.
  else if (watches.ran === 0 && sharedScanQueue()) after(() => kickRunner(raw))
  const monitorAlerts = await collectMonitorResults(shared, { fence })
  // #1042: one email per finished run of a live weekly play that found new leads, to the account only (lib/play-mail.ts:
  // claimed once under the lease's fence before it is sent; SMTP when configured, otherwise the host's outbox).
  await lease.keep()
  let playRunMails = 0
  try { playRunMails = await sendPlayRunMails(shared, { fence }) } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:play-run-mail', requestId }) }
  // #1090: workspaces whose work has stalled (a mailbox to reconnect, sending held for a day, an unreadable key, stale
  // reply checks, a search stuck running): one email a day to the account that owns the workspace, and one operator
  // message a day carrying reason counts and hashed workspace ids only (lib/ops/workspace-stalls.ts). Claimed per
  // workspace under the lease's fence before anything is sent.
  await lease.keep()
  let stallAlerts = { mail: 0, operator: 0 }
  try { stallAlerts = await sendWorkspaceStallAlerts(shared, { fence }) } catch (e) { fenced(e); captureError(new Error('Workspace stall alerts unavailable'), { source: 'worker', where: 'tick:workspace-stalls', requestId }) }
  // Weekly indexing checks: one TinyFish site: search per saved keyword, inside the tenant's
  // own 10-searches-per-week allowance (separate from the scan caps). Best-effort per tenant.
  let indexChecked = 0
  for (const t of await dueTenants(shared, Math.floor(Date.now() / 1000))) {
    await lease.keep()
    try { const r = await runIndexChecks(shared, t); if (Array.isArray(r) && r.length > 0) indexChecked++ } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:index-checks', tenantId: t, requestId }) }
  }
  // Expired and long-revoked sessions, at most 500 per tick (lib/sessions.ts); working sessions never match.
  await lease.keep()
  let sessionsReaped = 0
  try { sessionsReaped = (await reapAccountHistory(shared, { fence })).sessions } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:sessions', requestId }) }
  // Captured scan traces (lib/evals/capture.ts): every tenant's rows older than DAZL_TRACE_RETENTION_DAYS are deleted,
  // but only under an explicit valid retention - capture on alone purges nothing (retention hold); with capture unset,
  // off, on alone, or misconfigured nothing is deleted (traces_purged: 0). At most PURGE_LIMIT (500) rows per tick, oldest first, under the lease's fence like the
  // session reap: a lost lease deletes nothing and stops the tick. Otherwise best-effort: a failure never stops the tick.
  let tracesPurged = 0
  await lease.keep()
  try { tracesPurged = await purgeExpiredTraces(shared, { fence }) } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:trace-purge', requestId }) }
  // Audit retention (lib/audit.ts) is OFF until the owner sets AUDIT_RETENTION_DAYS: unset, off and invalid purge
  // nothing (invalid is reported, so a typo is an alert, not a policy). A valid period deletes events older than it,
  // a bounded batch per tick, inside the only transaction the delete trigger allows, fenced like every other write here.
  await lease.keep()
  const retention = auditRetention()
  let auditPurged = 0
  if (retention.state === 'on') {
    try { auditPurged = await purgeAudit(shared, { retainS: retention.retainS, fence }) } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:audit-retention', requestId }) }
  } else if (retention.state === 'invalid') captureError(new Error('AUDIT_RETENTION_DAYS is not a retention period; audit purge skipped'), { source: 'worker', where: 'tick:audit-retention', requestId })
  // Onboarding consent-evidence retention is NOT optional like AUDIT_RETENTION_DAYS: the owner decision of
  // 2026-11-02 (docs/DECISIONS.md, #564) keeps content-free onboarding_audit rows 2 years after a tenant's erasure
  // completed, then purges them (period provisional pending #535). Rows of live or still-deleting tenants never
  // match. Bounded batch, gated transaction, fenced like the audit purge above.
  await lease.keep()
  let onboardingAuditRedacted = 0
  try { onboardingAuditRedacted = await redactOnboardingAuditDetails(shared, { fence }) } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:onboarding-audit-redaction', requestId }) }
  let onboardingAuditPurged = 0
  try { onboardingAuditPurged = await purgeOnboardingAudit(shared, { fence }) } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:onboarding-audit-retention', requestId }) }
  // First-party signals (#390): every tenant's events older than the retention period it recorded are deleted, collecting
  // or not (an opt-out does not stop the clock), with the first-party leads left without an event. Fenced like the purges above.
  await lease.keep()
  let firstPartyPurged = 0
  try { firstPartyPurged = await purgeFirstPartyRetention(shared, { fence }) } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:first-party-retention', requestId }) }
  // #1701: a saved lead whose proof page has gone since its scan is rejected; 20 leads a tick, read 4 at a time for at most 20 seconds (lib/proof-backfill.ts).
  await lease.keep()
  const goneProof = { rejected: 0 }
  try { await rejectGoneProof(shared, { fence, tally: goneProof }) } catch (e) { fenced(e); captureError(e, { source: 'worker', where: 'tick:gone-proof', requestId }) }
  await finishRun(raw, runId, failures ? 'partial' : 'ok')
  return NextResponse.json({ ok: true, run: runId, tenants: done, tenant_failures: failures, tenant_holds: holds, first_touches: firstTouches, sequences, watches, first_play_repeats: firstPlayRepeats, monitor_jobs: monitorJobs.length, monitor_alerts: monitorAlerts, play_run_mails: playRunMails, stall_mails: stallAlerts.mail, stall_operator_alerts: stallAlerts.operator, sessions_reaped: sessionsReaped, index_checks: indexChecked, traces_purged: tracesPurged, audit_retention: retention.state === 'on' ? retention.days : retention.state, audit_purged: auditPurged, onboarding_audit_redacted: onboardingAuditRedacted, onboarding_audit_purged: onboardingAuditPurged, first_party_purged: firstPartyPurged, gone_proof_rejected: goneProof.rejected })
}
