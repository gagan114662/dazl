'use client'
import { useEffect, useRef, useState } from 'react'
import Caveat from '@/app/app/caveat'
import { GMAIL_EXPLAINER_PATH } from '@/lib/auth-google-explainer'

interface State { reply_reading_on: boolean; autopilot_available?: boolean; google_app_verified?: boolean; gmail: { email: string; status: string; read_granted: boolean } | null; sender: { sender_name: string; postal_address: string; booking_url?: string | null } | null; daily_cap: number; sent_24h: number; sent_today?: number }

export default function GmailPanel() {
  const [s, setS] = useState<State | null>(null)
  const [name, setName] = useState('')
  const [addr, setAddr] = useState('')
  const [booking, setBooking] = useState('')
  const [msg, setMsg] = useState('')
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
    setName(n => n || j.sender?.sender_name || '')
    setAddr(a => a || j.sender?.postal_address || '')
    setBooking(b => b || j.sender?.booking_url || '')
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

  async function saveSender(e: React.FormEvent) {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    setMsg('')
    try {
      const r = await fetch('/api/outreach/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sender_name: name, postal_address: addr, booking_url: booking }) })
      if (!r.ok) {
        const reason = r.status === 400 ? (await r.json().catch(() => null))?.error : null
        setMsg(r.status === 403 ? 'You need permission to change sender details.' : reason || 'Could not save sender details. Please try again.')
        return
      }
      setMsg('Sender details saved.')
      window.dispatchEvent(new Event('sender-updated'))
      void load()
    } catch { setMsg('Could not save sender details. Check your connection and try again.') }
    finally { setSaving(false) }
  }
  async function disconnect() {
    const response = await fetch('/api/gmail/disconnect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null)
    setJustConnected(false)
    if (response?.ok) {
      setGmailMsg('Gmail disconnected.')
      window.dispatchEvent(new Event('reply-reading-updated'))
    } else {
      setGmailMsg('Could not disconnect Gmail. Please try again.')
      void load()
    }
  }

  const retry = <p className="text-sm mb-3" role="alert">Could not check your Gmail connection or sender details. <button className="underline" onClick={() => void load()}>Try again</button></p>
  if (!s) return loadFailed ? retry : <p role="status" className="text-sm mb-4">Loading Gmail and sender details…</p>
  const field = 'field min-h-11 min-w-0 w-full text-sm'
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
      <form onSubmit={saveSender} className="flex flex-col gap-4 text-sm">
        <label className="flex flex-col gap-1">Name recipients see
          <input className={field} placeholder="Pat Smith, Acme Roofing" value={name} required maxLength={100} onChange={e => setName(e.target.value)} />
        </label>
        <div>
          <label className="block mb-1" htmlFor="sender-address">Mailing address</label>
          <input id="sender-address" aria-describedby="sender-address-help" className={field} value={addr} required maxLength={300} onChange={e => setAddr(e.target.value)} />
          <p id="sender-address-help" className="text-xs text-[var(--ink-2)] mt-1">Include your full mailing address in every outreach email to comply with anti-spam rules.</p>
        </div>
        <div>
          <label className="block mb-1" htmlFor="sender-booking">Booking link (optional)</label>
          <input id="sender-booking" aria-describedby="sender-booking-help" className={field} type="url" placeholder="https://cal.com/you" value={booking} maxLength={300} onChange={e => setBooking(e.target.value)} />
          <p id="sender-booking-help" className="text-xs text-[var(--ink-2)] mt-1">Use a full https link, such as your Cal.com or Calendly page. If you use automatic follow-ups, they include this link.</p>
        </div>
        <button disabled={saving} className="btn-ghost px-5 py-2 text-sm w-fit">{saving ? 'Saving…' : 'Save sender details'}</button>
      </form>
      {msg && <p className="text-sm text-[var(--ink-2)] mt-2" role="status">{msg}</p>}
    </div>
    </>
  )
}
