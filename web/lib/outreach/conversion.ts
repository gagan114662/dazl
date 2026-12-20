import type { Db } from '../db/client.ts'
import { tableExists } from '../db/table-exists.ts'
import { toCsv } from '../scan/csv.ts'

// Outcomes per signal kind and source, per tenant. Read-only: no table, column or write is added.
// Rows are the tenant's real (non-test) APPROVED messages (#1591), one per lead:
//   approved   = the person approved it and it is not back in draft: waiting to send, sending, sent, a send that was
//                interrupted ('uncertain'), or stopped after approval ('skipped' with an approval snapshot). A draft is
//                never counted, even one approved earlier and then edited, and a message skipped without ever being
//                approved is not counted. A sent message from before snapshots existed was approved, so it counts.
//                The snapshot is removed whenever a message goes back to draft (attribution.ts clearSignalContext), so
//                approve, edit, skip is not an approval: 'skipped' with a snapshot was skipped while approved.
//   sent       = approved messages with status 'sent'. Every count below is of sent messages only.
//   sent_readable = sent through a connected mailbox. A message the person sent from their own email app and recorded
//                with "I sent it" (sent_manually_at) is sent, but reply sync never reads it: it is left out of the base
//                of every reply figure, and a row with no readable send has unknown replies, never zero.
// A message's signal and source come from the snapshot taken at approval (outreach_signal_context); a message without
// one is counted in an explicit unknown bucket (NULL, NULL), never guessed from the lead's current tags.
//   replied    = a sent message with at least one inbound reply from a person: not auto, and not a delivery notice
//                (bounce, soft_bounce, bounce_review, bounce_unmatched)
//   interested = a sent message with at least one reply the rules classified 'positive' (rule-classified, not human-confirmed)
//   opted_out  = a sent message with a reply classified 'opt_out' (also counted in replied)
//   bounced    = a sent message with a confirmed permanent delivery failure ('bounce'); notices held for review are not counted
// Booking outcomes (#367) use Cal.com bookings matched to this message's lead (calcom_bookings.lead_id, matched by a unique email)
// and first received by dazl at or after the message's sent_at (created_at is dazl's receipt time of the booking's first event, not the
// Cal.com booking or meeting time). Each counts leads, not bookings, and none is causal credit:
//   booked     = the lead has a booking that still stands (scheduled, ended, held or no_show): a cancelled booking, or one
//                rescheduled away, no longer counts - its row (history) is kept; a reschedule's new booking counts instead
//   held       = a standing booking reconciled as held by a person (the only completion signal: MEETING_ENDED fires at the
//                scheduled end whether or not anyone joined, so 'ended' is not held)
//   no_show    = a standing booking Cal.com or a person marked no-show
//   cancelled  = the lead has a cancelled booking and no standing one
// A lead with several standing bookings can count in held and no_show both. Needs the calcom_bookings table and a sent_at; otherwise 0.
// One message per lead (UNIQUE tenant, lead), so a lead is never counted twice in one bucket.
// A lead with several stored signals is counted once, under its primary signal_kind from the approval snapshot.
// Association is by the reply's explicit outreach_message_id; replies without one are not attributed.
export interface ConversionRow {
  signal_kind: string | null
  source_kind: string | null
  approved: number // always > 0 for a returned row, and >= sent
  sent: number
  sent_readable: number // <= sent
  replied: number
  interested: number
  opted_out: number
  bounced: number
  booked: number
  held: number
  no_show: number
  cancelled: number
  reply_rate: number | null // replied / sent_readable; null when no send's replies could be read
}

const STANDING = "('scheduled', 'ended', 'held', 'no_show')"
const APPROVED = "(m.status IN ('approved', 'sending', 'sent', 'uncertain') OR (m.status = 'skipped' AND c.message_id IS NOT NULL))"
const READABLE = "m.status = 'sent' AND m.sent_manually_at IS NULL"
const NOT_A_PERSON = "('auto', 'bounce', 'soft_bounce', 'bounce_review', 'bounce_unmatched')"
// A booking of message m's lead, first received at or after m was sent, whose status satisfies `cond`.
const booking = (cond: string) => `EXISTS (SELECT 1 FROM calcom_bookings b WHERE b.tenant_id = m.tenant_id AND b.lead_id = m.lead_id AND ${cond}
  AND EXISTS (SELECT 1 FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = m.lead_id AND j.user_id = m.tenant_id) AND m.sent_at IS NOT NULL AND b.created_at >= m.sent_at)`
// How many sent messages have an inbound reply whose class satisfies `cond`.
const withReply = (cond: string) => `SUM(CASE WHEN ${READABLE} AND EXISTS (SELECT 1 FROM inbound_messages r WHERE r.tenant_id = m.tenant_id AND r.outreach_message_id = m.id
                       AND ${cond}) THEN 1 ELSE 0 END)`
const withBooking = (cond: string) => `SUM(CASE WHEN m.status = 'sent' AND ${cond} THEN 1 ELSE 0 END)`

export async function conversionBySignal(db: Db, tenantId: string): Promise<ConversionRow[]> {
  const hasBookings = await tableExists(db, 'calcom_bookings')
  const rows = await db.all<Omit<ConversionRow, 'reply_rate'>>(`
    SELECT c.signal_kind AS signal_kind, c.source_kind AS source_kind,
           COUNT(*) AS approved,
           SUM(CASE WHEN m.status = 'sent' THEN 1 ELSE 0 END) AS sent,
           SUM(CASE WHEN ${READABLE} THEN 1 ELSE 0 END) AS sent_readable,
           ${withReply(`r.classification NOT IN ${NOT_A_PERSON}`)} AS replied,
           ${withReply("r.classification = 'positive'")} AS interested,
           ${withReply("r.classification = 'opt_out'")} AS opted_out,
           ${withReply("r.classification = 'bounce'")} AS bounced,
           ${hasBookings ? withBooking(booking(`b.status IN ${STANDING}`)) : '0'} AS booked,
           ${hasBookings ? withBooking(booking("b.status = 'held'")) : '0'} AS held,
           ${hasBookings ? withBooking(booking("b.status = 'no_show'")) : '0'} AS no_show,
           ${hasBookings ? withBooking(`${booking("b.status = 'cancelled'")} AND NOT ${booking(`b.status IN ${STANDING}`)}`) : '0'} AS cancelled
    FROM outreach_messages m
    LEFT JOIN outreach_signal_context c ON c.message_id = m.id AND c.tenant_id = m.tenant_id
    WHERE m.tenant_id = ? AND m.test = 0 AND ${APPROVED}
    GROUP BY c.signal_kind, c.source_kind`, [tenantId])
  const num = (v: unknown) => Number(v ?? 0)
  const rate = (r: { reply_rate: number | null }) => r.reply_rate ?? -1
  return rows
    .map(r => {
      const sent = num(r.sent), readable = num(r.sent_readable), replied = num(r.replied)
      return { signal_kind: r.signal_kind, source_kind: r.source_kind, approved: num(r.approved), sent, sent_readable: readable, replied, interested: num(r.interested), opted_out: num(r.opted_out), bounced: num(r.bounced),
        booked: num(r.booked), held: num(r.held), no_show: num(r.no_show), cancelled: num(r.cancelled), reply_rate: readable > 0 ? replied / readable : null }
    })
    .sort((a, b) => Number(a.signal_kind === null) - Number(b.signal_kind === null) || rate(b) - rate(a) || b.sent - a.sent || b.approved - a.approved)
}

// Below this many, a count is shown as a count and no rate is worked out from it: one reply out of three sends is not
// "33 per 100". Sent per 100 approved needs this many approved; booked per 100 needs this many sent; the reply figures need
// this many sent emails whose replies can be read.
export const MIN_SAMPLE = 30
const per100 = (n: number, of: number) => Math.round((n * 1000) / of) / 10

// Coverage-aware report. Reply data exists only while Gmail reply reading is on. When it is off, an
// absent reply is unobserved, not zero: replied, interested, opted out, bounced and every reply rate are null (unknown),
// the counts seen while reading was on stay visible as observed_*, and rows rank by sent only.
// The same holds for a row whose every send was made from the person's own email app (sent_by_hand = sent): no reply
// to it can be read, so its reply counts are null whatever the setting.
// The *_per_100_approved figures (#1591) are null until the row has MIN_SAMPLE to stand on; the counts are always given.
// The reply figures are per 100 approved leads whose replies could be read: approved less sent_by_hand.
export interface ConversionReportRow {
  signal_kind: string | null
  source_kind: string | null
  approved: number
  sent: number
  sent_by_hand: number
  booked: number
  held: number
  no_show: number
  cancelled: number
  replied: number | null
  interested: number | null
  opted_out: number | null
  bounced: number | null
  reply_rate: number | null
  observed_replied: number
  observed_interested: number
  sent_per_100_approved: number | null
  replied_per_100_approved: number | null
  interested_per_100_approved: number | null
  booked_per_100_approved: number | null
}
export interface ConversionReport { reply_reading: boolean; min_sample: number; rows: ConversionReportRow[] }

function reportRow(r: ConversionRow, replyReading: boolean): ConversionReportRow {
  const byHand = r.sent - r.sent_readable
  const readableBase = r.approved - byHand
  const enoughRead = r.sent_readable >= MIN_SAMPLE
  const unreadable = r.sent > 0 && r.sent_readable === 0
  const read = <T,>(v: T): T | null => replyReading && !unreadable ? v : null
  return {
    signal_kind: r.signal_kind, source_kind: r.source_kind, approved: r.approved, sent: r.sent, sent_by_hand: byHand, booked: r.booked, held: r.held, no_show: r.no_show, cancelled: r.cancelled,
    replied: read(r.replied), interested: read(r.interested), opted_out: read(r.opted_out), bounced: read(r.bounced), reply_rate: read(r.reply_rate),
    observed_replied: r.replied, observed_interested: r.interested,
    sent_per_100_approved: r.approved >= MIN_SAMPLE ? per100(r.sent, r.approved) : null,
    replied_per_100_approved: enoughRead ? read(per100(r.replied, readableBase)) : null,
    interested_per_100_approved: enoughRead ? read(per100(r.interested, readableBase)) : null,
    booked_per_100_approved: r.sent >= MIN_SAMPLE ? per100(r.booked, r.approved) : null,
  }
}

export async function conversionReport(db: Db, tenantId: string, replyReading: boolean): Promise<ConversionReport> {
  const rows = (await conversionBySignal(db, tenantId)).map(r => reportRow(r, replyReading))
  if (!replyReading) rows.sort((a, b) => Number(a.signal_kind === null) - Number(b.signal_kind === null) || b.sent - a.sent || b.approved - a.approved)
  return { reply_reading: replyReading, min_sample: MIN_SAMPLE, rows }
}

// The report as a spreadsheet: the same numbers, one line per signal and source. An unknown count says "unknown", a
// figure without enough behind it is left empty, and the last column says why.
export const conversionLabel = (kind: string | null) => kind?.replace(/_/g, ' ') ?? 'unknown'
export const CONVERSION_COLUMNS = [
  { key: 'signal', label: 'Signal' }, { key: 'source', label: 'Source' }, { key: 'approved', label: 'Approved' }, { key: 'sent', label: 'Sent' },
  { key: 'sent_by_hand', label: 'Sent yourself (replies cannot be read)' },
  { key: 'replied', label: 'Replied' }, { key: 'interested', label: 'Interested (automatic label)' }, { key: 'booked', label: 'Booked' }, { key: 'held', label: 'Held' },
  { key: 'no_show', label: 'No-show' }, { key: 'cancelled', label: 'Cancelled' }, { key: 'opted_out', label: 'Opted out' }, { key: 'bounced', label: 'Bounced' },
  { key: 'sent_per_100_approved', label: 'Sent per 100 approved' }, { key: 'replied_per_100_approved', label: 'Replied per 100 approved' },
  { key: 'interested_per_100_approved', label: 'Interested per 100 approved' }, { key: 'booked_per_100_approved', label: 'Booked per 100 approved' },
  { key: 'note', label: 'Note' },
]
// Why a row has figures missing, naming the figures it covers. Empty when nothing is missing.
export function conversionNote(r: Pick<ConversionReportRow, 'approved' | 'sent' | 'sent_by_hand'>, rep: Pick<ConversionReport, 'reply_reading' | 'min_sample'>): string {
  const min = rep.min_sample, readable = r.sent - r.sent_by_hand
  if (r.approved < min) return `Too early to tell: fewer than ${min} approved`
  if (r.sent < min) return `Too early to tell for replies and bookings: fewer than ${min} sent`
  if (!rep.reply_reading) return 'Replies unknown: dazl is not reading replies in every mailbox these emails were sent from'
  if (readable === 0) return 'Replies unknown: every email was sent from your own email app where dazl cannot read replies'
  if (readable < min) return `Too early to tell for replies: fewer than ${min} sent emails whose replies dazl can read`
  return ''
}
export function conversionCsv(rep: ConversionReport): string {
  const count = (n: number | null) => n ?? 'unknown'
  return toCsv(rep.rows.map(r => ({
    ...r, signal: conversionLabel(r.signal_kind), source: conversionLabel(r.source_kind),
    replied: count(r.replied), interested: count(r.interested), opted_out: count(r.opted_out), bounced: count(r.bounced), note: conversionNote(r, rep),
  })), CONVERSION_COLUMNS)
}
