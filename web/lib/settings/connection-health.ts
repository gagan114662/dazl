import { GMAIL_EXPLAINER_PATH } from '../auth-google-explainer.ts'
import type { Db } from '../db/client.ts'
import { imapProblemLine } from '../email/imap-state-copy.ts'
import type { CrmProvider } from '../crm/index.ts'

type Reader = Pick<Db, 'get'>
type Timestamp = number | string | null

export interface ConnectionHealth {
  id: 'mailbox' | 'gmail' | 'crm' | 'calendar'
  name: string
  lastWorkedLabel: string
  lastWorkedAt: number | null
  error: string | null
  reconnectHref: string
}

function epoch(value: Timestamp | undefined): number | null {
  const seconds = Number(value)
  return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8_640_000_000_000 ? seconds : null
}

async function readMailbox(db: Reader, tenantId: string): Promise<ConnectionHealth | null> {
  const row = await db.get<{ provider: 'smtp' | 'outlook'; imap_state: string | null; imap_read_at: Timestamp; created_at: string }>(
    "SELECT provider, imap_state, imap_read_at, created_at FROM mailbox_connections WHERE tenant_id = ? AND provider IN ('smtp','outlook')", [tenantId])
  if (!row) return null
  const microsoft = row.provider === 'outlook'
  const replyRead = epoch(row.imap_read_at)
  const verified = epoch(Math.floor(Date.parse(row.created_at) / 1000))
  const replyIsLatest = replyRead !== null && (verified === null || replyRead > verified)
  return { id: 'mailbox', name: microsoft ? 'Microsoft mailbox' : 'App-password mailbox', lastWorkedLabel: replyIsLatest ? 'Last successful reply read' : 'Last verified connection',
    lastWorkedAt: replyIsLatest ? replyRead : verified, error: imapProblemLine(row.imap_state, microsoft ? 'microsoft' : 'app_password'), reconnectHref: '#smtp-title' }
}

async function readGmail(db: Reader, tenantId: string): Promise<ConnectionHealth | null> {
  const row = await db.get<{ connected_at: Timestamp; status: string }>(
    'SELECT connected_at, status FROM gmail_accounts WHERE tenant_id = ?', [tenantId])
  if (!row) return null
  return { id: 'gmail', name: 'Gmail', lastWorkedLabel: 'Last successful sign-in', lastWorkedAt: epoch(row.connected_at),
    error: row.status === 'active' ? null : 'Gmail needs to be reconnected.', reconnectHref: GMAIL_EXPLAINER_PATH }
}

async function readCrm(db: Reader, tenantId: string, loadProvider: () => Promise<CrmProvider | null>): Promise<ConnectionHealth | null> {
  const configured = await db.get<{ created_at: Timestamp }>(
    "SELECT created_at FROM tenant_connectors WHERE tenant_id = ? AND connector = 'crm' AND enabled = 1", [tenantId])
  if (!configured) return null
  const row: ConnectionHealth = { id: 'crm', name: 'CRM', lastWorkedLabel: 'Last successful push',
    lastWorkedAt: null, error: 'The saved CRM connection could not be read.', reconnectHref: '#crm' }
  const provider = await loadProvider().catch(() => null)
  if (!provider) return row
  // A push recorded in the same second as a save cannot be attributed to either connection.
  const args = [tenantId, 'crm:' + provider, epoch(configured.created_at) ?? 0]
  const [recent, success] = await Promise.all([
    db.get<{ status: string }>('SELECT status FROM connector_audit WHERE tenant_id = ? AND connector = ? AND created_at > ? ORDER BY created_at DESC, insert_seq DESC LIMIT 1', args),
    db.get<{ at: Timestamp }>("SELECT MAX(created_at) AS at FROM connector_audit WHERE tenant_id = ? AND connector = ? AND created_at > ? AND status = 'ok'", args),
  ])
  const error = recent?.status === 'worker_error' ? 'The last CRM push failed.'
    : recent?.status === 'uncertain' ? 'The CRM did not confirm the last push.' : null
  const names: Record<CrmProvider, string> = { hubspot: 'HubSpot', pipedrive: 'Pipedrive', webhook: 'CRM webhook' }
  return { ...row, name: names[provider], lastWorkedAt: epoch(success?.at), error }
}

async function readCalendar(db: Reader, tenantId: string): Promise<ConnectionHealth | null> {
  const row = await db.get<{ last_booking: Timestamp }>(`
    SELECT (SELECT MAX(b.created_at) FROM calcom_bookings b WHERE b.tenant_id = h.tenant_id AND b.created_at > h.created_at) AS last_booking
    FROM calcom_hooks h WHERE h.tenant_id = ?`, [tenantId])
  if (!row) return null
  // Cal.com stores received bookings. It does not persist a connection error or an attempt that did not authenticate.
  return { id: 'calendar', name: 'Cal.com', lastWorkedLabel: 'Last booking received', lastWorkedAt: epoch(row.last_booking),
    error: null, reconnectHref: '#calendar' }
}

export async function readConnectionHealth(db: Reader, scanDb: Reader, tenantId: string, loadCrmProvider: () => Promise<CrmProvider | null>) {
  const results = await Promise.allSettled([
    readMailbox(db, tenantId), readGmail(scanDb, tenantId), readCrm(scanDb, tenantId, loadCrmProvider), readCalendar(db, tenantId),
  ])
  const connections = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
  return { connections, incomplete: results.some(result => result.status === 'rejected') }
}
