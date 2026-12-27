import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { auditPush, checkpointCrmWrite, claimPush, claimState, claimStates, CrmPushError, crmDestination, disconnectCrm, finishClaim, getCrmConfig, readCrmAccount, reclaimPush, resolveClaim, saveCrmConfig, standingText, syncLead, type CrmProvider, type PriorPush, type PushStanding } from '@/lib/crm/index'
import { defaultLookup, resolvePublic } from '@/lib/net/public-fetch'
import { sameOriginJson } from '@/lib/same-origin'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { rateLimit } from '@/lib/rate-limit'
import { audit } from '@/lib/audit-route'
import { denied, stale } from '@/lib/workspace-access'

// Where a lead's push stands, as the card shows it. tracked: false for the generic webhook, which keeps no record.
const standingJson = (provider: CrmProvider, s: PushStanding) => ({ state: s.state, external_id: s.externalId, result: s.result, text: standingText(provider, s), at: s.at, tracked: true })

export async function GET(req?: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const db = getScanDb()
  let cfg: ReturnType<typeof getCrmConfig>
  try { cfg = getCrmConfig(db, user.tenantId) }
  catch {
    captureError(new Error('Saved CRM credential could not be read'), { source: 'route', where: '/api/crm', method: 'GET', requestId: req && requestIdOf(req) })
    return NextResponse.json({ error: 'The saved CRM connection could not be read.', code: 'crm_credential_unreadable' }, { status: 503 })
  }
  // Status only. The key/URL is never returned.
  const out = { configured: !!cfg, provider: cfg?.provider ?? null }
  // ?leads=a,b: what the last push of each of these leads did (#365). Read-only, and only this workspace's own push
  // records are read: an id from another workspace has none here, so it is simply absent from the answer.
  const ids = (req?.nextUrl?.searchParams.get('leads') ?? '').split(',').map(s => s.trim()).filter(s => s && s.length <= 100)
  if (!cfg || cfg.provider === 'webhook' || !ids.length) return NextResponse.json(out)
  const states = claimStates(db, user.tenantId, crmDestination(cfg), ids)
  return NextResponse.json({ ...out, leads: Object.fromEntries(Object.entries(states).map(([id, s]) => [id, standingJson(cfg.provider, s)])) })
}

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  if (!(await rateLimit(`crm:${user.tenantId}`, 20, 60_000)).ok) return NextResponse.json({ error: 'Too many requests' }, { status: 429 })
  const body = await req.json().catch(() => null)
  const db = getScanDb()
  switch (body?.action) {
    case 'save': {
      const cannot = denied(user, 'configure'); if (cannot) return cannot
      const old = stale(user); if (old) return old

      const provider = body?.provider
      if (!['hubspot', 'pipedrive', 'webhook'].includes(provider)) return NextResponse.json({ error: 'Pick HubSpot, Pipedrive or webhook' }, { status: 400 })
      const key = typeof body?.key === 'string' ? body.key.trim() : ''
      const url = typeof body?.url === 'string' ? body.url.trim() : ''
      if (provider === 'webhook' && !/^https:\/\/\S{4,400}$/.test(url)) return NextResponse.json({ error: 'Webhook URL must be https' }, { status: 400 })
      if (provider === 'webhook') {
        let host = ''
        try { host = new URL(url).hostname } catch { return NextResponse.json({ error: 'Webhook URL must be https' }, { status: 400 }) }
        // Save-time check; the push path re-validates at send time since DNS can be re-pointed later.
        if (!(await resolvePublic(host, defaultLookup))) return NextResponse.json({ error: 'Webhook URL must point at a public address' }, { status: 400 })
      }
      if (provider !== 'webhook' && key.length < 8) return NextResponse.json({ error: 'That key looks too short' }, { status: 400 })
      if (!process.env.DAZL_MASTER_KEY) return NextResponse.json({ error: 'Key storage is not available right now' }, { status: 503 })
      saveCrmConfig(db, user.tenantId, provider === 'webhook' ? { provider, url } : { provider, key })
      await audit(user, req, { action: 'credential.saved', resource: 'crm', id: provider, summary: { provider } })
      return NextResponse.json({ ok: true })
    }
    case 'disconnect': {
      const cannot = denied(user, 'configure'); if (cannot) return cannot
      const old = stale(user); if (old) return old
      if (disconnectCrm(db, user.tenantId)) await audit(user, req, { action: 'credential.removed', resource: 'crm' })
      return NextResponse.json({ ok: true })
    }
    case 'push':
    case 'status':
    case 'resolve': {
      const cfg = getCrmConfig(db, user.tenantId)
      if (!cfg) return NextResponse.json({ error: 'Connect a CRM in Settings first' }, { status: 400 })
      const leadId = typeof body?.lead_id === 'string' ? body.lead_id : ''
      const lead = db.prepare('SELECT l.id, l.scan_job_id, l.company, l.name, l.contact, l.signal, l.source_url, l.fit, l.intent, l.why FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?').get(leadId, user.tenantId) as { id: string; scan_job_id: string; company: string; name: string; contact: string | null; signal: string; source_url: string; fit: number | null; intent: number | null; why: string | null } | undefined
      if (!lead) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      // the generic webhook keeps its own protocol: no record id, no claim
      const dest = cfg.provider === 'webhook' ? null : crmDestination(cfg)
      // read-only: where this lead's push stands (the page's recheck); nothing is claimed or sent
      if (body.action === 'status') return NextResponse.json(dest ? standingJson(cfg.provider, claimState(db, user.tenantId, dest, lead.id)) : { state: 'none', external_id: null, result: null, text: '', at: null, tracked: false })
      const account = dest ? await readCrmAccount(cfg) : null
      if (dest && !account) return NextResponse.json({ error: 'Dazl could not verify the connected CRM account. Nothing was changed.', outcome: 'failed' }, { status: 502 })
      if (body.action === 'resolve') {
        // The user checked the CRM after an unknown result and says whether the record is there. Only then may the
        // lead be pushed again (when it is not there).
        if (typeof body?.created !== 'boolean') return NextResponse.json({ error: 'Say whether the contact is in your CRM' }, { status: 400 })
        if (!dest || !resolveClaim(db, user.tenantId, dest, lead.id, body.created, undefined, account)) return NextResponse.json({ error: 'Nothing to resolve for this lead in the connected CRM account' }, { status: 409 })
        auditPush(db, user.tenantId, cfg.provider, lead, body.created ? 'resolved_created' : 'resolved_not_created')
        await audit(user, req, { action: 'crm.resolved', resource: 'lead', id: lead.id, summary: { provider: cfg.provider, created: body.created } })
        return NextResponse.json({ ok: true })

      }
      // One request at a time holds the lead (the claim). A lead never pushed, or whose push definitely created
      // nothing, is created. One the CRM already has is updated by its stored record id; one whose push has an unknown
      // result is looked up first (syncLead). Neither ever sends a second create while the record may exist.
      let attemptId = ''
      let prior: PriorPush = { state: 'none' }
      let priorStatus: 'ok' | 'resolved_created' | 'uncertain' | null = null
      const confirm = body.confirm_link
      if (confirm !== undefined && (!dest || confirm?.provider !== cfg.provider || confirm?.account_id !== account || typeof confirm?.external_id !== 'string')) {
        return NextResponse.json({ error: 'The original account ID does not match the connected CRM. Nothing was changed.', outcome: 'link_mismatch' }, { status: 409 })
      }
      if (dest) {
        const c = confirm === undefined ? claimPush(db, user.tenantId, dest, lead.id, undefined, account) : null
        if (c && 'blocked' in c && c.blocked === 'account_changed') return NextResponse.json({ error: 'This lead was pushed to a different CRM account. Reconnect that account to push again. Nothing was changed.', outcome: 'failed' }, { status: 409 })
        if (c && 'blocked' in c && c.blocked === 'confirm_link') return NextResponse.json({ error: 'Confirm the original CRM account on this lead’s card before refreshing evidence.', outcome: 'confirm_link', provider: cfg.provider, external_id: c.externalId }, { status: 409 })
        const again = !c || ('blocked' in c && c.blocked !== 'in_progress') ? reclaimPush(db, user.tenantId, dest, lead.id, undefined, account, confirm?.external_id) : null
        if (again) {
          attemptId = again.attemptId
          prior = { state: again.prior, externalId: again.externalId, ageSeconds: again.ageSeconds, created: again.created, legacy: again.legacy, evidencePending: again.evidencePending }
          priorStatus = again.priorStatus
        } else if (c && 'attemptId' in c) attemptId = c.attemptId
        else if (confirm !== undefined) return NextResponse.json({ error: 'This saved link could not be confirmed. Check the lead’s CRM status before trying again.', outcome: 'failed' }, { status: 409 })
        else return NextResponse.json({ error: 'This lead is being pushed right now. Wait a moment, then check your CRM.', outcome: 'in_progress' }, { status: 409 })
      }
      const priorId = prior.state === 'none' ? null : prior.externalId
      // A result that cannot be recorded leaves the claim pending (it turns unknown), so a retry is never made safe by
      // a failed write: the response says unknown too.
      const finish = (status: 'ok' | 'failed' | 'uncertain' | 'resolved_created', id: string | null, record: Parameters<typeof finishClaim>[8]) => {
        if (!dest) return true
        try { return finishClaim(db, user.tenantId, dest, lead.id, attemptId, status, id, undefined, record) } catch (e) { captureError(e, { source: 'route', where: '/api/crm', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) }); return false }
      }
      // the push reached the CRM (or may have), so the trail says so even when its result could not be recorded
      const unknownReply = async () => {
        await audit(user, req, { action: 'crm.pushed', resource: 'lead', id: lead.id, summary: { provider: cfg.provider, outcome: 'unknown', result_recorded: false } })
        return NextResponse.json({ error: 'The result of this push could not be recorded. Check your CRM for this contact first, then record what you found.', outcome: 'unknown' }, { status: 502 })
      }
      let r: Awaited<ReturnType<typeof syncLead>>
      try {
        r = await syncLead(cfg, lead, prior, undefined, {
          checkpoint: (id, change) => {
            if (!dest || !account || !checkpointCrmWrite(db, user.tenantId, dest, lead.id, attemptId, account, id, change)) throw new Error('Dazl could not save the progress of this push')
          },
        })
      } catch (e) {
        const unknown = e instanceof CrmPushError && e.outcome === 'unknown'
        const reason = e instanceof Error ? e.message : 'Push failed'
        // keep: the record dazl holds is still this lead's record (its update or check did not go through), so the
        // lead stays done with that record and the reason is what the card shows
        const keep = !unknown && e instanceof CrmPushError && e.keep && (priorStatus === 'ok' || priorStatus === 'resolved_created')
        // the id stored is the one the failed check or update was about, which is the record actually verified
        const keptId = keep ? (e as CrmPushError).externalId ?? priorId : null
        const recorded = keep ? finish(priorStatus as 'ok' | 'resolved_created', keptId, { result: 'failed', reason })
          : unknown ? finish('uncertain', (e as CrmPushError).externalId ?? priorId, { result: 'unknown', reason })
          : finish('failed', null, { result: 'failed', reason })
        if (!recorded) return unknownReply()
        auditPush(db, user.tenantId, cfg.provider, lead, unknown ? 'uncertain' : 'worker_error')
        await audit(user, req, { action: 'crm.pushed', resource: 'lead', id: lead.id, summary: { provider: cfg.provider, outcome: unknown ? 'unknown' : 'failed' } })
        captureError(e, { source: 'route', where: '/api/crm', method: 'POST', tenantId: user.tenantId, requestId: requestIdOf(req) })
        // an unknown result that a lookup could not settle is the lead's standing state, not a gateway fault
        return NextResponse.json({ error: reason, outcome: unknown ? 'unknown' : 'failed', result: unknown ? 'unknown' : 'failed', ...(keep ? { external_id: keptId } : {}), ...(unknown && cfg.provider === 'webhook' ? { resolution: 'webhook_endpoint' } : {}) }, { status: unknown && prior.state === 'unknown' ? 409 : 502 })
      }
      // the person said it is there and no record id is known: the claim stays as they resolved it
      const status = r.result === 'already' && !r.externalId && priorStatus === 'resolved_created' ? 'resolved_created' : 'ok'
      if (!finish(status, r.externalId, { result: r.result, reason: r.warning })) return unknownReply()
      // a lead the CRM already had, found unchanged: nothing was sent or changed, so there is nothing for the trail
      if (!(r.result === 'already' && prior.state === 'done')) {
        auditPush(db, user.tenantId, cfg.provider, lead, 'ok')
        await audit(user, req, { action: 'crm.pushed', resource: 'lead', id: lead.id, summary: { provider: cfg.provider, outcome: 'ok' } })
      }
      return NextResponse.json({ ok: true, result: r.result, ...(r.result === 'already' ? { already: true } : {}), message: r.message, external_id: r.externalId })
    }
    default:
      return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  }
}
