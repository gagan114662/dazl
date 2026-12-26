import { NextRequest, NextResponse } from 'next/server'
import { audit } from '@/lib/audit-route'
import { getDb } from '@/lib/db/client'
import { connectMailbox } from '@/lib/email/connect-mailbox'
import { disconnectSmtpMailbox, imapMailboxStatus, ownMailboxSignIn, removeImapSettings, smtpMailboxStatus } from '@/lib/email/smtp-store'
import { microsoftConfigured } from '@/lib/email/microsoft-sign-in'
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
  const r = await connectMailbox(await getDb(), user.tenantId, body)
  if (!r.ok) return NextResponse.json(r.body, { status: r.status })
  await audit(user, req, { action: 'credential.saved', resource: 'smtp', id: r.id })
  return NextResponse.json(r.body)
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
