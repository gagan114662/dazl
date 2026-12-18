'use client'
import { useEffect, useState } from 'react'

interface Row { signal_kind: string | null; source_kind: string | null; sent: number; booked: number; held: number; no_show: number; cancelled: number; replied: number | null; interested: number | null; reply_rate: number | null; observed_replied: number; observed_interested: number }
interface Report { reply_reading: boolean; rows: Row[] }

export default function ConversionPanel() {
  const [rep, setRep] = useState<Report | null>(null)
  useEffect(() => { fetch('/api/outreach/conversion').then(r => r.ok ? r.json() : null).then(setRep).catch(() => setRep(null)) }, [])
  // nothing sent yet: no heading, no table and no fine print until there is something to show
  if (!rep || rep.rows.length === 0) return null
  const unk = (n: number | null, seen: number) => n === null ? `unknown${seen > 0 ? ` (${seen} seen earlier)` : ''}` : String(n)
  return (
    <section className="mb-4" aria-label="Reply rate by signal">
      {!rep.reply_reading && (
        <p className="text-sm mb-2">Gmail reply reading is off. Reply rates are unknown, and the table is sorted by emails sent.</p>
      )}
      <details className="drawer card">
        <summary className="font-medium text-sm cursor-pointer">Reply rate by signal</summary>
        <div className="px-4 pb-4 pt-2">
          <details className="mb-3"><summary className="text-sm text-[var(--ink-2)] cursor-pointer">How these are counted</summary>
            <p className="text-sm sm:text-xs text-[var(--ink-2)] mt-2">Sent emails only. Each lead counts once. Rates cover only replies dazl recorded. Gaps in reply reading can make the numbers incomplete.</p>
            <ul className="space-y-2 text-sm text-[var(--ink-2)] mt-3">
              <li><strong>Replied</strong> excludes automatic replies and delivery failures. <strong>Interested</strong> is an automatic label. Check the reply yourself.</li>
              <li><strong>Booked</strong> means the lead’s email matched an active Cal.com booking after the send. Rescheduling counts once. <strong>Cancelled</strong> means all bookings for that lead were cancelled.</li>
              <li><strong>Held</strong> counts meetings someone marked as held in Settings. Cal.com cannot confirm that a meeting took place.</li>
            </ul>
          </details>
          <div className="overflow-x-auto" role="region" aria-label="Reply and booking counts" tabIndex={0}>
          <table className="w-full min-w-max text-sm tabular-nums [overflow-wrap:normal]">
            <thead><tr className="text-left text-xs text-[#555] border-b border-black/10"><th className="p-2">Signal</th><th className="p-2">Source</th><th className="p-2">Sent</th><th className="p-2">Replied</th><th className="p-2">Reply rate</th><th className="p-2">Interested</th><th className="p-2">Booked</th><th className="p-2">Held</th><th className="p-2">No-show</th><th className="p-2">Cancelled</th></tr></thead>
            <tbody>
              {rep.rows.map((r, k) => (
                <tr key={k} className="border-b border-black/5">
                  <td className="p-2">{r.signal_kind?.replace(/_/g, ' ') ?? 'unknown'}</td>
                  <td className="p-2">{r.source_kind?.replace(/_/g, ' ') ?? 'unknown'}</td>
                  <td className="p-2">{r.sent}</td>
                  <td className="p-2">{unk(r.replied, r.observed_replied)}</td>
                  <td className="p-2">{r.reply_rate === null ? 'unknown' : `${Math.round(r.reply_rate * 100)}% (${r.replied} of ${r.sent})`}</td>
                  <td className="p-2">{unk(r.interested, r.observed_interested)}</td>
                  <td className="p-2">{r.booked}</td>
                  <td className="p-2">{r.held}</td>
                  <td className="p-2">{r.no_show}</td>
                  <td className="p-2">{r.cancelled}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </div>
      </details>
    </section>
  )
}
