'use client'
import { useId, useState } from 'react'
import { copyOutText, mailtoHref, type CopyOutEmail } from '@/lib/outreach/copy-out-text'

// Copy-out (Refs #2198): an approved email the person sends themselves when no mailbox is connected. Copy puts To, Subject
// and the body (footer and unsubscribe link included) on the clipboard as plain text; "Open in my email app" is a mailto:
// link with the same three, offered only while it fits the length email apps accept; "I sent it" records the send.
// Connecting a mailbox stays the recommended path. Every control is at least 44px tall and labelled for screen readers.
const control = 'inline-flex items-center justify-center min-h-11 px-3 text-sm'

export default function CopyOut({ email, title, intro, onSent, recommendConnect = true }: { email: CopyOutEmail; title: string; intro: string; onSent: () => Promise<void>; recommendConnect?: boolean }) {
  const [status, setStatus] = useState('')
  const [manual, setManual] = useState(false) // the clipboard was refused: show the text to copy by hand
  const [busy, setBusy] = useState(false)
  const id = useId()
  const text = copyOutText(email)
  const href = mailtoHref(email)

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setManual(false)
      setStatus('Copied. Paste it into a new email, check it, and send it from your own email app.')
    } catch {
      setManual(true)
      setStatus('Your browser did not allow copying. Select the text below and copy it.')
    }
  }
  async function sent() {
    setBusy(true)
    try { await onSent() } finally { setBusy(false) }
  }

  return (
    <section className="border border-black/10 rounded-md p-4 mt-1 flex flex-col gap-3" aria-labelledby={`${id}-title`} data-testid="copy-out">
      <div>
        <h3 id={`${id}-title`} className="text-sm font-medium">{title}</h3>
        <p className="text-sm text-[#555] mt-1">{intro}</p>
      </div>
      {recommendConnect && <div className="flex flex-wrap items-center gap-2">
        <a className={`btn-primary ${control}`} href="/app/settings#gmail">Connect your mailbox</a>
        <span className="text-xs text-[#666]">Recommended: dazl then sends it for you and keeps count.</span>
      </div>}
      <div>
        <p className="text-sm text-[#555] mb-2">{recommendConnect ? 'Or send it yourself:' : 'Send it yourself:'}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={`btn-ghost ${control}`} onClick={() => void copy()} aria-describedby={`${id}-status`}>Copy email</button>
          {href && <a className={`btn-ghost ${control}`} href={href}>Open in my email app</a>}
          <button type="button" className={`btn-ghost ${control}`} disabled={busy} onClick={() => void sent()}>I sent it</button>
        </div>
        {!href && <p className="text-xs text-[#666] mt-2">This email is too long to open in an email app from here. Copy it instead.</p>}
        <p className="text-xs text-[#666] mt-2">Your name, mailing address and unsubscribe link are already in the text. After you send it, press I sent it so dazl counts the contact.</p>
      </div>
      <p id={`${id}-status`} className="text-xs text-[#111]" role="status" aria-live="polite">{status}</p>
      {manual && <textarea className="bg-white border border-black/20 rounded px-3 py-2 text-sm" rows={10} readOnly value={text} aria-label="Email to copy" onFocus={e => e.currentTarget.select()} />}
    </section>
  )
}
