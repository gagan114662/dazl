// Connecting a workspace's own mailbox with an app password (Refs #2122). PUT /api/settings/smtp runs connectMailbox
// once it has checked who is asking; the operator command scripts/set-mailbox.mts runs it on the host through
// operatorConnectMailbox. One function, so a mailbox connected either way gets the same checks and the same save.
import type { Db } from '../db/client.ts'
import { record } from '../audit.ts'
import { EMAIL_RE } from '../gmail/mime.ts'
import { IMAP_TLS_PORT, verifyImapMailbox, type ImapDeps } from './imap-client.ts'
import { cleanAppPassword } from './provider-notes.ts'
import { verifySmtpMailbox } from './smtp-connect.ts'
import { carriedIncoming, savedIncoming, saveSmtpMailbox } from './smtp-store.ts'

export type ConnectDeps = { smtp?: Parameters<typeof verifySmtpMailbox>[1]; imap?: ImapDeps }
export type Connected = {
  mailbox: { id: string; host: string; port: number; username: string }
  imap?: { host: string; port: number; state: null; state_at: null; read_at: null }
}
// status and body are the route's answer; neither ever carries the password.
export type ConnectResult = { ok: true; id: string; body: Connected } | { ok: false; status: 400 | 404 | 409 | 422; body: Record<string, unknown> }

const INVALID = { ok: false, status: 400, body: { error: 'Invalid SMTP settings' } } as const

// body: the JSON the Settings form sends. Nothing is saved unless the outgoing server, and the incoming one when there is
// one, accepted the sign-in.
export async function connectMailbox(db: Db, workspaceId: string, body: unknown, deps: ConnectDeps = {}): Promise<ConnectResult> {
  if (!body || typeof body !== 'object') return INVALID
  const { host, port, username, password: typedPassword, imapHost, imapHostConfirmed } = body as Record<string, unknown>
  const password = typeof typedPassword === 'string' && typeof host === 'string' ? cleanAppPassword(typedPassword, host) : typedPassword
  // Optional: the mailbox's incoming server, so replies and delivery notices can be read (Refs #2122). Absent or empty,
  // the incoming server already saved for this address is kept (and signed in to again with these details); with none saved the
  // connection only sends. Removing it is DELETE with part 'incoming', never a side effect of a save.
  if (imapHost !== undefined && imapHost !== null && (typeof imapHost !== 'string' || imapHost.length > 253)) return INVALID
  const typed = typeof imapHost === 'string' && imapHost.trim() ? imapHost.trim().toLowerCase() : null
  if (typeof host !== 'string' || host.length > 253 || (port !== 465 && port !== 587)
    // The sign-in is the sender: it becomes the From address and the envelope sender (lib/outreach/mailbox.ts), so it must be an email address.
    || typeof username !== 'string' || !EMAIL_RE.test(username.trim()) || username.length > 320
    || typeof password !== 'string' || !password || password.length > 1024) {
    return INVALID
  }

  // The incoming server saved for another address, left in the form: nothing is signed in to with this password until the
  // person types it for this address (the form sends imapHostConfirmed only after the field was edited).
  if (typed && imapHostConfirmed !== true) {
    const savedFor = await carriedIncoming(db, workspaceId, username, typed)
    if (savedFor) return { ok: false, status: 409, body: { error: 'incoming_server_from_other_mailbox', part: 'incoming', saved_for: savedFor } }
  }
  const mailbox = { host: host.trim().toLowerCase(), port, username: username.trim(), password }
  try {
    await verifySmtpMailbox(mailbox, deps.smtp)
  } catch {
    return { ok: false, status: 422, body: { error: 'Could not verify the SMTP mailbox' } }
  }
  const incoming = typed ?? (await savedIncoming(db, workspaceId, mailbox.username))?.host ?? null
  // The incoming server is signed in to as well, with the same address and app password, before anything is saved: a
  // mailbox is never stored half-working. Port 993 only (TLS from the first byte); no message is read here.
  if (incoming) {
    try {
      await verifyImapMailbox({ host: incoming, port: IMAP_TLS_PORT, username: mailbox.username, password }, deps.imap)
    } catch {
      return { ok: false, status: 422, body: { error: 'Could not verify the incoming mail server', part: 'incoming' } }
    }
  }
  const id = await saveSmtpMailbox(db, workspaceId, { ...mailbox, imap: incoming ? { host: incoming, port: IMAP_TLS_PORT } : null })
  return {
    ok: true, id,
    body: {
      mailbox: { id, host: mailbox.host, port, username: mailbox.username },
      ...(incoming ? { imap: { host: incoming, port: IMAP_TLS_PORT, state: null, state_at: null, read_at: null } } : {}),
    },
  }
}

// The operator command on the host, for a workspace whose owner cannot type the app password into Settings. The
// workspace must exist; the save is recorded in its audit trail as the route records it, with the operator as a
// support actor instead of a signed-in member. Unlike the route, a failed audit write fails the command: the operator
// is there to see it. The save has already committed by then, so the error names the mailbox that stays connected.
export async function operatorConnectMailbox(db: Db, o: { workspace: string; operator: string; body: Record<string, unknown> }, deps: ConnectDeps = {}): Promise<ConnectResult> {
  if (!await db.get('SELECT 1 AS found FROM organizations WHERE id = ?', [o.workspace])) return { ok: false, status: 404, body: { error: 'No such workspace' } }
  const r = await connectMailbox(db, o.workspace, o.body, deps)
  if (!r.ok) return r
  try {
    await record(db, { tenantId: o.workspace, actorId: `op:${o.operator}`, actorKind: 'support', action: 'credential.saved', resourceType: 'smtp', resourceId: r.id })
  } catch (e) {
    throw new Error(`mailbox ${r.id} is connected, but its credential.saved audit event was not recorded: ${e instanceof Error ? e.message : 'unknown error'}`)
  }
  return r
}
