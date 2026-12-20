'use client'
import { useEffect, useState } from 'react'
import { signalLabel, sourceLabel } from '@/lib/outreach/signal-label'

interface Row {
  signal_kind: string | null; source_kind: string | null; approved: number; sent: number; sent_by_hand: number; booked: number; held: number; no_show: number; cancelled: number
  replied: number | null; interested: number | null; opted_out: number | null; bounced: number | null; reply_rate: number | null; observed_replied: number; observed_interested: number
  sent_per_100_approved: number | null; replied_per_100_approved: number | null; interested_per_100_approved: number | null; booked_per_100_approved: number | null
}
interface Report { reply_reading: boolean; min_sample: number; rows: Row[] }
const EARLY = 'too early to tell'

export default function ConversionPanel() {
  const [rep, setRep] = useState<Report | null>(null)
  useEffect(() => { fetch('/api/outreach/conversion').then(r => r.ok ? r.json() : null).then(setRep).catch(() => setRep(null)) }, [])
  // nothing sent yet: no heading, no table and no fine print until there is something to show
  if (!rep || rep.rows.length === 0) return null
  const unk = (n: number | null, seen: number) => n === null ? `unknown${seen > 0 ? ` (${seen} seen earlier)` : ''}` : String(n)
  // A rate needs enough behind it: under the minimum the counts beside it are all that is shown.
  // Replies can be read only for mail that went out through the connected mailbox, so that is the base of the rate.
  const replyRate = (r: Row) => {
    const readable = r.sent - r.sent_by_hand
    if (!rep.reply_reading || (r.sent > 0 && readable === 0)) return 'unknown'
    return readable < rep.min_sample || r.reply_rate === null ? EARLY : `${Math.round(r.reply_rate * 100)}% (${r.replied} of ${readable})`
  }
  const per100 = (r: Row) => {
    if (r.sent_per_100_approved === null) return EARLY
    const sent = `${r.sent_per_100_approved} sent`
    if (r.booked_per_100_approved === null) return `${sent}; replies and bookings: ${EARLY}`
    const replies = r.replied_per_100_approved !== null ? `${r.replied_per_100_approved} replied, ${r.interested_per_100_approved} interested` : r.replied === null ? 'replies unknown' : `replies: ${EARLY}`
    return `${sent}, ${replies}, ${r.booked_per_100_approved} booked`
  }
  return (
    <section className="mb-4" aria-label="Reply rate by signal">
      {!rep.reply_reading && (
        <p className="text-sm mb-2">dazl is not reading replies in every mailbox you sent from. Reply rates are unknown, and the table is sorted by emails sent.</p>
      )}
      <details className="drawer card">
        <summary className="font-medium text-sm cursor-pointer">Reply rate by signal</summary>
        <div className="px-4 pb-4 pt-2">
          <details className="mb-3"><summary className="text-sm text-[var(--ink-2)] cursor-pointer">How these are counted</summary>
            <p className="text-sm sm:text-xs text-[var(--ink-2)] mt-2">Sent emails only. Each lead counts once. Rates cover only replies dazl recorded. Gaps in reply reading can make the numbers incomplete.</p>
            <p className="text-sm sm:text-xs text-[var(--ink-2)] mt-2"><strong>Approved</strong> counts leads whose email you approved, including ones waiting to send or stopped before sending. A draft you reopened for editing is not counted. A rate appears only once it has {rep.min_sample} emails behind it: {rep.min_sample} approved for the sent figure, {rep.min_sample} sent for bookings, and {rep.min_sample} sent through your connected mailbox for replies. Before that, only the counts are shown.</p>
            <p className="text-sm sm:text-xs text-[var(--ink-2)] mt-2"><strong>Sent yourself</strong> counts emails you sent from your own email app and marked as sent. dazl cannot read their replies, so the reply figures leave them out.</p>
            <ul className="space-y-2 text-sm text-[var(--ink-2)] mt-3">
              <li><strong>Replied</strong> excludes automatic replies and delivery failures. <strong>Interested</strong> is an automatic label. Check the reply yourself. <strong>Opted out</strong> replies asked not to be contacted. <strong>Bounced</strong> counts confirmed delivery failures only.</li>
              <li><strong>Booked</strong> means the lead’s email matched an active Cal.com booking after the send. Rescheduling counts once. <strong>Cancelled</strong> means all bookings for that lead were cancelled.</li>
              <li><strong>Held</strong> counts meetings someone marked as held in Settings. Cal.com cannot confirm that a meeting took place.</li>
            </ul>
          </details>
          <div className="overflow-x-auto" role="region" aria-label="Reply and booking counts" tabIndex={0}>
          <table className="w-full min-w-max text-sm tabular-nums [overflow-wrap:normal]">
            <thead><tr className="text-left text-xs text-[#555] border-b border-black/10"><th className="p-2">Signal</th><th className="p-2">Source</th><th className="p-2">Approved</th><th className="p-2">Sent</th><th className="p-2">Sent yourself</th><th className="p-2">Replied</th><th className="p-2">Reply rate</th><th className="p-2">Interested</th><th className="p-2">Booked</th><th className="p-2">Held</th><th className="p-2">No-show</th><th className="p-2">Cancelled</th><th className="p-2">Opted out</th><th className="p-2">Bounced</th><th className="p-2">Per 100 approved</th></tr></thead>
            <tbody>
              {rep.rows.map((r, k) => (
                <tr key={k} className="border-b border-black/5">
                  <td className="p-2">{r.signal_kind ? signalLabel(r.signal_kind) : 'unknown'}</td>
                  <td className="p-2">{r.source_kind ? sourceLabel(r.source_kind) : 'unknown'}</td>
                  <td className="p-2">{r.approved}</td>
                  <td className="p-2">{r.sent}</td>
                  <td className="p-2">{r.sent_by_hand}</td>
                  <td className="p-2">{unk(r.replied, r.observed_replied)}</td>
                  <td className="p-2">{replyRate(r)}</td>
                  <td className="p-2">{unk(r.interested, r.observed_interested)}</td>
                  <td className="p-2">{r.booked}</td>
                  <td className="p-2">{r.held}</td>
                  <td className="p-2">{r.no_show}</td>
                  <td className="p-2">{r.cancelled}</td>
                  <td className="p-2">{r.opted_out ?? 'unknown'}</td>
                  <td className="p-2">{r.bounced ?? 'unknown'}</td>
                  <td className="p-2">{per100(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <a className="btn-ghost btn-sm mt-3 inline-block" href="/api/outreach/conversion/export" download>Download CSV</a>
        </div>
      </details>
    </section>
  )
}
