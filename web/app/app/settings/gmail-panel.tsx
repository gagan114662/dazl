'use client'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import Caveat from '@/app/app/caveat'
import { GMAIL_EXPLAINER_PATH } from '@/lib/auth-google-explainer'

const senderInputs = { sender_name: 'sender-name', postal_address: 'sender-address', booking_url: 'sender-booking' }
type SenderField = keyof typeof senderInputs
type SenderProblem = { field?: SenderField; message: string }

interface State { reply_reading_on: boolean; autopilot_available?: boolean; google_app_verified?: boolean; gmail: { email: string; status: string; read_granted: boolean } | null; sender: { sender_name: string; postal_address: string; booking_url?: string | null } | null; daily_cap: number; sent_24h: number; sent_today?: number }

export default function GmailPanel() {
  const router = useRouter()
  const [s, setS] = useState<State | null>(null)
  // An empty edit is deliberate. Background Gmail and reply updates only replace untouched fields.
  const [edits, setEdits] = useState<Partial<Record<SenderField, string>>>({})
  const name = edits.sender_name ?? s?.sender?.sender_name ?? ''
  const addr = edits.postal_address ?? s?.sender?.postal_address ?? ''
  const booking = edits.booking_url ?? s?.sender?.booking_url ?? ''
  const [problem, setProblem] = useState<SenderProblem | null>(null)
  const [saved, setSaved] = useState(false)
  const [gmailMsg, setGmailMsg] = useState('')
  const [loadFailed, setLoadFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [justConnected, setJustConnected] = useState(false) // back from Google's grant: offer the way back to the emails

  const requests = useRef({ latest: 0 })
  async function load() {
    const request = ++requests.current.latest
    const j: State | null = await fetch('/api/outreach/settings').then(r => r.ok ? r.json() : null).catch(() => null)
    if (request !== requests.current.latest) return
    setLoadFailed(!j)
    if (!j) return
    setS(j)
  }
  useEffect(() => {
    const sequence = requests.current
    void Promise.resolve().then(load) // after the effect, as the other panels load (react-hooks/set-state-in-effect)
    const refreshReplyReading = () => void load()
    window.addEventListener('reply-reading-updated', refreshReplyReading)
    const q = new URLSearchParams(window.location.search).get('gmail')
    // Google's redirect lands at the top of Settings: bring this panel (and its next step) into view.
    // The sections above load on their own and can push it back down, so it keeps its place while they settle
    // (up to 3s), unless the user scrolls first.
    if (q) {
      const page = document.getElementById('gmail')?.closest('main')?.firstElementChild
      const put = () => document.getElementById('gmail-connection')?.scrollIntoView({ block: 'start' })
      setTimeout(put, 0)
      if (page && typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(put); ro.observe(page)
        const stop = () => { ro.disconnect(); window.removeEventListener('wheel', stop); window.removeEventListener('touchstart', stop); window.removeEventListener('keydown', stop) }
        window.addEventListener('wheel', stop, { passive: true }); window.addEventListener('touchstart', stop, { passive: true }); window.addEventListener('keydown', stop)
        setTimeout(stop, 3000)
      }
    }
    void Promise.resolve().then(() => {
      if (q === 'connected') { setGmailMsg('Gmail connected.'); setJustConnected(true) }
      else if (q) setGmailMsg('Gmail was not connected. Try again.')
    })
    return () => {
      sequence.latest++
      window.removeEventListener('reply-reading-updated', refreshReplyReading)
    }
  }, [])
  // The Inbox booking-link shortcut may arrive before the settings request finishes.
  const loaded = s !== null
  useEffect(() => {
    if (loaded && window.location.hash === '#sender-details') document.getElementById('sender-details')?.scrollIntoView()
  }, [loaded])

  useEffect(() => {
    if (problem?.field) document.getElementById(senderInputs[problem.field])?.focus()
  }, [problem])

  function edit(field: SenderField, value: string) {
    setEdits(previous => ({ ...previous, [field]: value }))
    if (!problem?.field || problem.field === field) setProblem(null)
    setSaved(false)
  }

  async function saveSender(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    setSaved(false)
    if (!name.trim()) return setProblem({ field: 'sender_name', message: 'Enter the name recipients will see.' })
    if (!addr.trim()) return setProblem({ field: 'postal_address', message: 'Enter your full mailing address.' })
    const link = e.currentTarget.querySelector<HTMLInputElement>('#sender-booking')
    if (booking.trim() && (!booking.trim().startsWith('https://') || link?.validity.typeMismatch)) {
      return setProblem({ field: 'booking_url', message: 'Enter a full booking link starting with https:// or leave it empty.' })
    }
    setSaving(true)
    setProblem(null)
    try {
      const r = await fetch('/api/outreach/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sender_name: name, postal_address: addr, booking_url: booking }) })
      if (!r.ok) {
        const reason = r.status === 400 ? await r.json().catch(() => null) : null
        const field = typeof reason?.field === 'string' && Object.hasOwn(senderInputs, reason.field) ? reason.field as SenderField : undefined
        setProblem({ field, message: r.status === 403 ? 'You need permission to change sender details.'
          : typeof reason?.error === 'string' ? reason.error : 'Could not save sender details. Please try again.' })
        return
      }
      // A slow or failed follow-up GET must not make a successful save look undone.
      setS(previous => previous && { ...previous, sender: { sender_name: name, postal_address: addr, booking_url: booking } })
      setEdits({})
      setSaved(true)
      window.dispatchEvent(new Event('sender-updated'))
      void load()
    } catch { setProblem({ message: 'Could not save sender details. Check your connection and try again.' }) }
    finally { setSaving(false) }
  }
  async function disconnect() {
    const response = await fetch('/api/gmail/disconnect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null)
    setJustConnected(false)
    if (response?.ok) {
      setGmailMsg('Gmail disconnected.')
      router.refresh()
      window.dispatchEvent(new Event('reply-reading-updated'))
    } else {
      setGmailMsg('Could not disconnect Gmail. Please try again.')
      void load()
    }
  }

  const retry = <p className="text-sm mb-3" role="alert">Could not check your Gmail connection or sender details. <button className="underline" onClick={() => void load()}>Try again</button></p>
  if (!s) return loadFailed ? retry : <p role="status" className="text-sm mb-4">Loading Gmail and sender details…</p>
  const field = 'field min-h-11 min-w-0 w-full text-sm'
  const fieldError = (key: SenderField) => problem?.field === key &&
    <p id={senderInputs[key] + '-error'} role="alert" className="mt-1 text-sm text-dazl-alert">{problem.message}</p>
  return (
    <>
    <div id="gmail-connection" className="card p-6 mb-4 scroll-mt-6">
      <h3 className="font-semibold mb-1">Gmail</h3>
      {loadFailed && retry}
      {gmailMsg && <p className="text-sm mb-2" role="status">{gmailMsg}{justConnected && <> <a className="underline" href="/app/outreach">Back to Outreach to send your approved emails</a></>}</p>}
      <Caveat className="text-[var(--ink-2)] text-sm mb-4" summary={`Send from Gmail after you approve each email${s.autopilot_available ? ' (or on autopilot, if you turn it on)' : ''}. New connections only ask Google for permission to send email as you.`}>Emails go out from your own Gmail. {s.autopilot_available ? 'By default each one is sent after you approve it. If you turn on autopilot below, it can send first emails on its own within the limits you set.' : 'Each one is sent only after you approve it and click send.'} Connecting asks Google only for permission to send email as you. {s.reply_reading_on
          ? 'For new connections, dazl does not ask to read your mailbox. Your account previously granted read access and has accepted the current terms. Replies and delivery-failure notices for dazl outreach are checked. You can disconnect at any time, and reconnecting makes it send-only.'
          : 'dazl does not ask to read your mailbox, so replies and delivery-failure notices arrive in your own Gmail inbox and are not shown in dazl. An account connected earlier with read access keeps it until it is disconnected or reconnected; reconnecting makes it send-only.'}</Caveat>
      {s?.gmail ? (
        <div className="text-sm mb-4">
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <span>{s.gmail.email} {s.gmail.status === 'active' ? '(connected)' : '(needs reconnecting)'}</span>
            <span className="flex flex-wrap items-center gap-3">
              {s.gmail.status !== 'active' && <a href={GMAIL_EXPLAINER_PATH} className="underline text-[#111]">Reconnect</a>}
              <button onClick={disconnect} className="underline min-h-11 text-[var(--ink)]">Disconnect</button>
            </span>
          </div>
          {s.gmail.status === 'active' && (
            <p className="text-[#666] text-xs mt-1">{s.reply_reading_on ? 'Reply reading: on. Replies in dazl outreach threads and delivery-failure notices for its sends are checked.'
              : s.gmail.read_granted ? 'Reply reading: off. Accept the current terms under Replies and follow-ups to turn it on.'
              : 'Send only. dazl does not read this mailbox: replies and delivery-failure notices arrive in your Gmail inbox.'}</p>
          )}
          {s.gmail.status !== 'active' && !s.google_app_verified && (
            <p className="text-[#666] text-xs mt-1" data-testid="gmail-panel-verification-note">{'Reconnecting goes through Google again: dazl is waiting on Google\'s review of its app, so Google first shows a warning that says "Google hasn\'t verified this app". That is expected. On the warning, click "Advanced", then "Go to dazl.ai (unsafe)".'}</p>
          )}
        </div>
      ) : (
        <div className="mb-4">
          <a href={GMAIL_EXPLAINER_PATH} className="inline-block btn-primary px-5 py-2 text-sm">Connect Gmail</a>
          <p className="text-[var(--ink-2)] text-xs mt-2">dazl does not ask to read your mailbox. Check Gmail for replies and delivery notices.</p>
          {!s?.google_app_verified && <p className="text-[#666] text-xs mt-2" data-testid="gmail-panel-verification-note">{'One heads-up: dazl is waiting on Google\'s review of its app, so Google first shows a warning that says "Google hasn\'t verified this app". That is expected. The page before Google explains it; on the warning itself, click "Advanced", then "Go to dazl.ai (unsafe)".'}</p>}
        </div>
      )}
    </div>
    <div id="sender-details" className="card p-6 mb-4 scroll-mt-6">
      <h3 className="font-semibold mb-1">Sender details</h3>
      {typeof s.daily_cap === 'number' && <p className="text-sm text-[var(--ink-2)] mb-4">Sent today: {s.sent_today ?? s.sent_24h} of {s.daily_cap}. The count starts again at midnight in your account’s time zone (UTC if none is saved).</p>}
      <form onSubmit={saveSender} noValidate className="flex flex-col gap-4 text-sm">
        <div>
          <label className="block mb-1" htmlFor="sender-name">Name recipients see</label>
          <input id="sender-name" className={field} value={name} required maxLength={100} disabled={saving}
            aria-invalid={problem?.field === 'sender_name'} aria-describedby={problem?.field === 'sender_name' ? 'sender-name-error' : undefined}
            onChange={e => edit('sender_name', e.target.value)} />
          {fieldError('sender_name')}
        </div>
        <div>
          <label className="block mb-1" htmlFor="sender-address">Mailing address</label>
          <input id="sender-address" className={field} value={addr} required maxLength={300} disabled={saving}
            aria-invalid={problem?.field === 'postal_address'} aria-describedby={problem?.field === 'postal_address' ? 'sender-address-help sender-address-error' : 'sender-address-help'}
            onChange={e => edit('postal_address', e.target.value)} />
          {fieldError('postal_address')}
          <p id="sender-address-help" className="text-xs text-[var(--ink-2)] mt-1">Include your full mailing address in every outreach email to comply with anti-spam rules.</p>
        </div>
        <div>
          <label className="block mb-1" htmlFor="sender-booking">Booking link (optional)</label>
          <input id="sender-booking" className={field} type="url" placeholder="https://cal.com/you" value={booking} maxLength={300} disabled={saving}
            aria-invalid={problem?.field === 'booking_url'} aria-describedby={problem?.field === 'booking_url' ? 'sender-booking-help sender-booking-error' : 'sender-booking-help'}
            onChange={e => edit('booking_url', e.target.value)} />
          {fieldError('booking_url')}
          <p id="sender-booking-help" className="text-xs text-[var(--ink-2)] mt-1">Paste your full booking link, such as https://calendly.com/you. We include it in automatic follow-ups.</p>
        </div>
        <button disabled={saving} className="btn-ghost px-5 py-2 text-sm w-fit">{saving ? 'Saving…' : 'Save sender details'}</button>
      </form>
      {problem && !problem.field && <p className="text-sm text-dazl-alert mt-2" role="alert">{problem.message}</p>}
      {saved && <p className="text-sm text-[var(--ink-2)] mt-2" role="status">Sender details saved.</p>}
    </div>
    </>
  )
}
