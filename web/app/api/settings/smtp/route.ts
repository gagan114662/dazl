import { NextRequest, NextResponse } from 'next/server'
import { audit } from '@/lib/audit-route'
import { getDb } from '@/lib/db/client'
import { verifySmtpMailbox } from '@/lib/email/smtp-connect'
import { cleanAppPassword } from '@/lib/email/provider-notes'
import { EMAIL_RE } from '@/lib/gmail/mime'
import { carriedIncoming, disconnectSmtpMailbox, imapMailboxStatus, ownMailboxSignIn, removeImapSettings, savedIncoming, saveSmtpMailbox, smtpMailboxStatus } from '@/lib/email/smtp-store'
import { microsoftConfigured } from '@/lib/email/microsoft-sign-in'
import { IMAP_TLS_PORT, verifyImapMailbox } from '@/lib/email/imap-client'
import { sameOriginJson } from '@/lib/same-origin'
import { requireUser } from '@/lib/scan/service'
import { denied, stale } from '@/lib/workspace-access'

export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const db = await getDb()
  // imap: present only when the mailbox was saved with its incoming server (Refs #2122): where replies are read from and
  // how the last read went. Never the sign-in. Refs #2402: sign_in 'microsoft' marks a mailbox connected with Microsoft
  // sign-in, and microsoft: true says this server can offer it; both are absent otherwise, so an app-password mailbox
  // reads as before.
  const imap = await imapMailboxStatus(db, user.tenantId)
  const mailbox = await smtpMailboxStatus(db, user.tenantId)
  const microsoftMailbox = !!mailbox && await ownMailboxSignIn(db, user.tenantId) === 'microsoft'
  return NextResponse.json({ mailbox: microsoftMailbox ? { ...mailbox, sign_in: 'microsoft' } : mailbox, ...(imap ? { imap } : {}), ...(microsoftConfigured() ? { microsoft: true } : {}) })
}

export async function PUT(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'configure'); if (no) return no
  const old = stale(user); if (old) return old
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })

  const body: unknown = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') return NextResponse.json({ error: 'Invalid SMTP settings' }, { status: 400 })
  const { host, port, username, password: typedPassword, imapHost, imapHostConfirmed } = body as Record<string, unknown>
  const password = typeof typedPassword === 'string' && typeof host === 'string' ? cleanAppPassword(typedPassword, host) : typedPassword
  // Optional: the mailbox's incoming server, so replies and delivery notices can be read (Refs #2122). Absent or empty,
  // the incoming server already saved for this address is kept (and signed in to again with these details); with none saved the
  // connection only sends. Removing it is DELETE with part 'incoming', never a side effect of a save.
  if (imapHost !== undefined && imapHost !== null && (typeof imapHost !== 'string' || imapHost.length > 253)) {
    return NextResponse.json({ error: 'Invalid SMTP settings' }, { status: 400 })
  }
  const typed = typeof imapHost === 'string' && imapHost.trim() ? imapHost.trim().toLowerCase() : null
  if (typeof host !== 'string' || host.length > 253 || (port !== 465 && port !== 587)
    // The sign-in is the sender: it becomes the From address and the envelope sender (lib/outreach/mailbox.ts), so it must be an email address.
    || typeof username !== 'string' || !EMAIL_RE.test(username.trim()) || username.length > 320
    || typeof password !== 'string' || !password || password.length > 1024) {
    return NextResponse.json({ error: 'Invalid SMTP settings' }, { status: 400 })
  }

  // The incoming server saved for another address, left in the form: nothing is signed in to with this password until the
  // person types it for this address (the form sends imapHostConfirmed only after the field was edited).
  if (typed && imapHostConfirmed !== true) {
    const savedFor = await carriedIncoming(await getDb(), user.tenantId, username, typed)
    if (savedFor) return NextResponse.json({ error: 'incoming_server_from_other_mailbox', part: 'incoming', saved_for: savedFor }, { status: 409 })
  }
  const mailbox = { host: host.trim().toLowerCase(), port, username: username.trim(), password }
  try {
    await verifySmtpMailbox(mailbox)
  } catch {
    return NextResponse.json({ error: 'Could not verify the SMTP mailbox' }, { status: 422 })
  }
  const incoming = typed ?? (await savedIncoming(await getDb(), user.tenantId, mailbox.username))?.host ?? null
  // The incoming server is signed in to as well, with the same address and app password, before anything is saved: a
  // mailbox is never stored half-working. Port 993 only (TLS from the first byte); no message is read here.
  if (incoming) {
    try {
      await verifyImapMailbox({ host: incoming, port: IMAP_TLS_PORT, username: mailbox.username, password })
    } catch {
      return NextResponse.json({ error: 'Could not verify the incoming mail server', part: 'incoming' }, { status: 422 })
    }
  }
  const id = await saveSmtpMailbox(await getDb(), user.tenantId, { ...mailbox, imap: incoming ? { host: incoming, port: IMAP_TLS_PORT } : null })
  await audit(user, req, { action: 'credential.saved', resource: 'smtp', id })
  return NextResponse.json({
    mailbox: { id, host: mailbox.host, port, username: mailbox.username },
    ...(incoming ? { imap: { host: incoming, port: IMAP_TLS_PORT, state: null, state_at: null, read_at: null } } : {}),
  })
}

export async function DELETE(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'configure'); if (no) return no
  const old = stale(user); if (old) return old
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })

  const body = await req.json().catch(() => null) as { id?: unknown; part?: unknown } | null
  const id = body?.id
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  if (body?.part !== undefined && body.part !== 'incoming') return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  // part 'incoming': stop reading from this mailbox and forget its incoming server; the mailbox keeps sending.
  if (body?.part === 'incoming') {
    if (!await removeImapSettings(await getDb(), user.tenantId, id)) return NextResponse.json({ error: 'connection_changed' }, { status: 409 })
    await audit(user, req, { action: 'credential.removed', resource: 'smtp_incoming', id })
    return NextResponse.json({ ok: true })
  }
  if (!await disconnectSmtpMailbox(await getDb(), user.tenantId, id)) {
    return NextResponse.json({ error: 'connection_changed' }, { status: 409 })
  }
  await audit(user, req, { action: 'credential.removed', resource: 'smtp', id })
  return NextResponse.json({ ok: true })
}
