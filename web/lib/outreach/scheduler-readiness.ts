import type Database from 'better-sqlite3'
import { getState } from './autopilot.ts'
import { hasReadConsent } from './replies.ts'
import { gmailStatus } from '../gmail/oauth.ts'
import { getSettings } from './service.ts'
import { anyUncertainSend, tableExists } from './send-budget.ts'
import { sendingMailbox, smtpFollowupWait, type FollowupWait } from './mailbox.ts'

// Configuration facts only. Every gate is scoped to this tenant's own rows and settings (anyUncertainSend takes the tenant id). This is not a heartbeat and says nothing about one sequence.
export type SchedulerFlag = 'kill_switch' | 'operator_off' | 'paused' | 'configured_on'
export interface Gate { id: 'gmail' | 'read_consent' | 'mailbox' | 'sender_identity' | 'uncertain_send'; ok: boolean; scope: 'account'; why?: FollowupWait }
export function schedulerReadiness(db: Database.Database, tenantId: string, env: Record<string, string | undefined> = process.env): { scheduler: SchedulerFlag; gates: Gate[] } {
  const scheduler: SchedulerFlag = env.AUTOPILOT_KILL === '1' ? 'kill_switch' : env.SEQUENCES_ENABLED !== '1' ? 'operator_off' : getState(db, tenantId).paused ? 'paused' : 'configured_on'
  const g = gmailStatus(db, tenantId)
  return { scheduler, gates: [
    ...mailboxGates(db, tenantId, g),
    { id: 'sender_identity', ok: !!getSettings(db, tenantId), scope: 'account' },
    { id: 'uncertain_send', ok: !anyUncertainSend(db, tenantId), scope: 'account' },
  ] }
}

// An account that sends from its own mailbox needs that mailbox, read recently, in place of the two Gmail gates. So does
// one that no longer has it while a set whose first email left from it is still running.
function mailboxGates(db: Database.Database, tenantId: string, g: ReturnType<typeof gmailStatus>): Gate[] {
  const via = sendingMailbox(db, tenantId)
  const stranded = () => g?.status !== 'active' && tableExists(db, 'sequences')
    ? db.prepare(`SELECT m.sent_from FROM sequences s JOIN outreach_messages m ON m.id = s.message_id AND m.tenant_id = s.tenant_id
        WHERE s.tenant_id = ? AND s.status IN ('approved','active') AND m.smtp_message_id IS NOT NULL AND m.sent_from IS NOT NULL LIMIT 1`).get(tenantId) as { sent_from: string } | undefined
    : undefined
  const from = via?.kind === 'smtp' ? via.email : stranded()?.sent_from
  if (from) {
    const why = smtpFollowupWait(db, tenantId, from, Math.floor(Date.now() / 1000))
    return [{ id: 'mailbox', ok: !why, scope: 'account', ...(why ? { why } : {}) }]
  }
  return [
    { id: 'gmail', ok: g?.status === 'active', scope: 'account' },
    { id: 'read_consent', ok: hasReadConsent(db, tenantId) && g?.read_granted === true, scope: 'account' },
  ]
}
