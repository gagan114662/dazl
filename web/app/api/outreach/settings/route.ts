import { autopilotAvailable } from '@/lib/outreach/autopilot'
import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { gmailStatus } from '@/lib/gmail/oauth'
import { readyMailbox } from '@/lib/outreach/mailbox'
import { sqliteDb } from '@/lib/db/client'
import { gmailReadingOn, ownMailboxReading } from '@/lib/outreach/reply-reading'
import { googleAppVerified } from '@/lib/auth-google-explainer'
import { getSettings, OutreachError, saveSettings, sendCapToday, sentLast24h } from '@/lib/outreach/service'
import { sameOriginJson } from '@/lib/same-origin'
import { accountSendCount } from '@/lib/outreach/send-budget'
import { readAccountZone } from '@/lib/account-zone'
import { getDb } from '@/lib/db/client'
import { audit } from '@/lib/audit-route'
import { denied } from '@/lib/workspace-access'

// account_sent_24h is the whole rolling budget the daily cap is checked against (first touches, follow-ups, sequence steps,
// re-opens); sent_24h is first touches only. #1618: daily_cap is this account's cap for a person's own sends (by its age) and
// sent_today is everything sent since midnight in the account's own zone (#2054), which is what that cap is checked against.
// mailbox: the address a Send would go out from now (Gmail when active, else the SMTP mailbox; Refs #2122). Read-only.
// own_mailbox_reading: whether replies in that SMTP mailbox are read ('on', 'failing' when the last read failed, 'off').
export async function GET() {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const db = getScanDb()
  const today = sendCapToday(db, user.tenantId, undefined, await readAccountZone(await getDb(), user.tenantId))
  return NextResponse.json({ autopilot_available: autopilotAvailable(), google_app_verified: googleAppVerified(), gmail: gmailStatus(db, user.tenantId), mailbox: readyMailbox(db, user.tenantId), reply_reading_on: await gmailReadingOn(sqliteDb(db), user.tenantId), own_mailbox_reading: await ownMailboxReading(sqliteDb(db), user.tenantId), sender: getSettings(db, user.tenantId) ?? null, daily_cap: today.cap, sent_today: today.sent_today, sent_24h: sentLast24h(db, user.tenantId), account_sent_24h: accountSendCount(db, user.tenantId, Math.floor(Date.now() / 1000)) })
}

export async function PUT(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'configure'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const body = await req.json().catch(() => null)
  if (typeof body?.sender_name !== 'string' || typeof body?.postal_address !== 'string') return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  try {
    saveSettings(getScanDb(), user.tenantId, { sender_name: body.sender_name, postal_address: body.postal_address, booking_url: body.booking_url })
    // which settings, never the sender name, address or link themselves
    await audit(user, req, { action: 'settings.changed', resource: 'sender', summary: { booking_link: typeof body.booking_url === 'string' && body.booking_url.trim() !== '' } })
    return NextResponse.json({ ok: true })
  } catch (e) {
    if (e instanceof OutreachError) {
      if (e.code === 'bad_postal_address') return NextResponse.json({ field: 'postal_address', error: 'Enter your full mailing address (required by anti-spam law).' }, { status: 400 })
      if (e.code === 'bad_booking_url') return NextResponse.json({ field: 'booking_url', error: 'The booking link must be a full https URL (or leave it empty).' }, { status: 400 })
      if (e.code === 'bad_sender_name') return NextResponse.json({ field: 'sender_name', error: 'Enter the name recipients will see.' }, { status: 400 })
    }
    throw e
  }
}
