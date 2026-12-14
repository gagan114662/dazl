import type Database from 'better-sqlite3'
import { hasConsent } from './ledger.ts'
import { norm, READ_CONSENT_VERSION } from './store.ts'
import { smtpSenderStillCurrent } from './mailbox.ts'
import { OPTED_OUT_SQL, optedOutParams } from './opt-out-scope.ts'

// The shared authority recheck for every send handoff, Gmail or the tenant's own SMTP mailbox (Refs #739, #925, #405, #467, #2122).
// Call it synchronously right before the handoff, AFTER every await on the path (token fetch, reply sync, draft text, approval
// wait): authority can change during an await, and a send must reflect the state now, not the state when the path started.
// It re-reads, from the database, the things a person can change meanwhile:
//   - the sending identity: the connected account must still be active and still the address the message was prepared for
//   - suppression: an opt-out or bounce recorded meanwhile stops the send
//   - recipient consent: when the path relies on a ledger consent scope, it must still be valid and unrevoked
//   - the tenant switch: when the path runs under autopilot, autopilot must still be enabled and not paused (and follow-ups on)
// Returns null when the send may proceed, else the refusal reason. Any read that fails is a refusal ('authority_unreadable'):
// nothing is handed to Gmail on an authority nobody could read. The caller releases its claim and records no 'sent' state.
export interface SendAuthorityInput {
  to: string
  /** the address the message was prepared and approved to send from */
  sender: string
  /** the time at the handoff boundary: callers compute it immediately before this call, not when the path started */
  now: number
  /** 'enabled': the tenant's autopilot switch is on (a calibration check runs while autopilot is paused, so pause is not read);
   *  'running': on and not paused; 'followups': running and the warm follow-up switch on */
  autopilot?: 'enabled' | 'running' | 'followups'
  /** ledger consent scope the path relies on (email channel), e.g. 'followup' or 'sequence' */
  consentScope?: string
  /** when set, the consent row must carry exactly this evidence_ref (e.g. 'sequence:<id>'), so a grant for another
   *  sequence or flow to the same recipient never authorises this send */
  consentEvidenceRef?: string
  /** the refresh_ct generation the path's token was minted from (getAccessTokenBound): a replaced connection refuses, even at the same address */
  expectRefreshCt?: string
  /** #2122: set when the message goes out over the tenant's own SMTP mailbox: the sending identity is then that connection
   *  (lib/outreach/mailbox.ts), which must still be the mailbox the tenant sends from, at the same address and the same
   *  connection id (a reconnect, even at the same address, is a new connection). Unset: the Gmail connection, as before. */
  smtpConnectionId?: string
}

export function recheckSendAuthority(db: Database.Database, tenantId: string, i: SendAuthorityInput): string | null {
  try {
    if (i.smtpConnectionId !== undefined) {
      const why = smtpSenderStillCurrent(db, tenantId, { email: i.sender, connectionId: i.smtpConnectionId })
      if (why) return why
    } else {
      const acct = db.prepare('SELECT email, status, refresh_ct FROM gmail_accounts WHERE tenant_id = ?').get(tenantId) as { email: string; status: string; refresh_ct: string } | undefined
      if (!acct || acct.status !== 'active') return 'gmail_not_connected'
      if (acct.email.toLowerCase() !== i.sender.toLowerCase()) return 'sender_changed'
      if (i.expectRefreshCt !== undefined && acct.refresh_ct !== i.expectRefreshCt) return 'connection_replaced'
    }
    if (db.prepare(OPTED_OUT_SQL).get(...optedOutParams(tenantId, norm(i.to)))) return 'suppressed'
    if (i.consentScope) {
      const ok = i.consentEvidenceRef
        ? db.prepare("SELECT 1 FROM consent_ledger WHERE tenant_id = ? AND contact = ? AND channel = 'email' AND scope = ? AND evidence_ref = ? AND revoked_at IS NULL AND expires_at > ?").get(tenantId, norm(i.to), i.consentScope, i.consentEvidenceRef, i.now)
        : hasConsent(db, tenantId, i.to, 'email', i.consentScope, i.now)
      if (!ok) return 'no_consent'
    }
    if (i.autopilot) {
      const st = db.prepare('SELECT enabled, paused, followups_enabled FROM autopilot_settings WHERE tenant_id = ?').get(tenantId) as { enabled: number; paused: number; followups_enabled: number } | undefined
      if (!st || Number(st.enabled) !== 1) return 'autopilot_off'
      if (i.autopilot !== 'enabled' && Number(st.paused) === 1) return 'paused'
      if (i.autopilot === 'followups' && Number(st.followups_enabled) !== 1) return 'followups_off'
    }
    return null
  } catch {
    return 'authority_unreadable'
  }
}

// The read-side twin (Refs #928, #415): re-proves, after an await and before anything read is stored or granted from, that the
// mail-read consent still stands at the current version and that the connection the sync started with is still the live one:
// same account, same address, still active and read-granted, same refresh ciphertext (a disconnect and reconnect, even to the
// same address, is a different connection). Returns null or the refusal reason; an unreadable check is a refusal.
export interface ReadAuthorityInput { email: string; refreshCt: string }
export function recheckReadAuthority(db: Database.Database, tenantId: string, i: ReadAuthorityInput): string | null {
  try {
    const c = db.prepare('SELECT version FROM mail_read_consent WHERE tenant_id = ?').get(tenantId) as { version: string } | undefined
    if (c?.version !== READ_CONSENT_VERSION) return 'read_consent_absent'
    const a = db.prepare('SELECT email, status, read_granted, refresh_ct FROM gmail_accounts WHERE tenant_id = ?').get(tenantId) as { email: string; status: string; read_granted: number; refresh_ct: string } | undefined
    if (!a || a.status !== 'active') return 'gmail_not_connected'
    if (a.email.toLowerCase() !== i.email.toLowerCase() || a.refresh_ct !== i.refreshCt) return 'connection_changed'
    if (Number(a.read_granted) !== 1) return 'read_not_granted'
    return null
  } catch {
    return 'authority_unreadable'
  }
}
