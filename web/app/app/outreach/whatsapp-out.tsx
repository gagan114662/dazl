'use client'
import { useId, useState } from 'react'
import type { WhatsAppView } from '@/lib/outreach/copy-out-text'

// WhatsApp click-to-chat for an approved email (contact depth). Each link opens WhatsApp on the person's own phone or
// computer with the approved words filled in (footer and unsubscribe link included), to a number the company publishes on
// its own website. They press send themselves, one lead at a time; dazl sends nothing and can't see the chat. "I sent it on
// WhatsApp" records it, so the lead's state and the day's count see the contact and no email goes to them as well.
const control = 'inline-flex items-center justify-center min-h-11 px-3 text-sm'

export default function WhatsAppOut({ view, onSent }: { view: WhatsAppView; onSent: (phone: string) => Promise<void> }) {
  const [picked, setPicked] = useState(view.numbers[0]?.e164 ?? '')
  const [busy, setBusy] = useState(false)
  const id = useId()
  const number = view.numbers.find(n => n.e164 === picked) ?? view.numbers[0]
  if (!number) return null
  async function sent() {
    setBusy(true)
    try { await onSent(number.e164) } finally { setBusy(false) }
  }
  return (
    <section className="border border-black/10 rounded-md p-4 mt-3 flex flex-col gap-3" aria-labelledby={`${id}-title`} data-testid="whatsapp-out">
      <div>
        <h3 id={`${id}-title`} className="text-sm font-medium">Or send it on WhatsApp yourself</h3>
        <p className="text-sm text-[#555] mt-1">Opens WhatsApp with this email&apos;s words filled in. It only reaches them if this business uses WhatsApp on its published number.</p>
      </div>
      {view.numbers.length > 1
        ? <fieldset className="flex flex-col gap-1 text-sm"><legend className="text-xs text-[#555] mb-1">Number published on their website</legend>
          {view.numbers.map(n => <label key={n.e164} className="flex items-center gap-2 min-h-11"><input type="radio" name={`${id}-n`} value={n.e164} checked={picked === n.e164} onChange={() => setPicked(n.e164)} /> {n.e164} <a className="underline text-xs" href={n.source_url} target="_blank" rel="noopener noreferrer nofollow">source</a></label>)}
        </fieldset>
        : <p className="text-sm">To {number.e164} <a className="underline text-xs" href={number.source_url} target="_blank" rel="noopener noreferrer nofollow">published here</a></p>}
      <div className="flex flex-wrap gap-2">
        <a className={`btn-ghost ${control}`} href={number.href} target="_blank" rel="noopener noreferrer">Open in WhatsApp</a>
        <button type="button" className={`btn-ghost ${control}`} disabled={busy} onClick={() => void sent()}>I sent it on WhatsApp</button>
      </div>
      <p className="text-xs text-[#666]">Send it to this one business only. If they ask you to stop, press They asked me to stop on this email, and dazl will not email or message them again.</p>
    </section>
  )
}
