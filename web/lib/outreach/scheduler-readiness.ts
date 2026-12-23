import type Database from 'better-sqlite3'
import { getState } from './autopilot.ts'
import { hasReadConsent } from './replies.ts'
import { gmailStatus } from '../gmail/oauth.ts'
import { getSettings } from './service.ts'
import { anyUncertainSend, tableExists } from './send-budget.ts'
import { sendingMailbox, smtpFollowupWait, smtpSetSender, type FollowupWait } from './mailbox.ts'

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
  const from = via?.kind === 'smtp' ? via.email : g?.status !== 'active' && tableExists(db, 'sequences') ? smtpSetSender(db, tenantId) : null
  if (from) {
    const why = smtpFollowupWait(db, tenantId, from, Math.floor(Date.now() / 1000))
    return [{ id: 'mailbox', ok: !why, scope: 'account', ...(why ? { why } : {}) }]
  }
  return [
    { id: 'gmail', ok: g?.status === 'active', scope: 'account' },
    { id: 'read_consent', ok: hasReadConsent(db, tenantId) && g?.read_granted === true, scope: 'account' },
  ]
}
