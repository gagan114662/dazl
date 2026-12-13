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
  const [justConnected, setJustConnected] = useState(false) // back from Google's grant: offer the way back to the emails

  const requests = useRef({ latest: 0 })
  async function load() {
    const request = ++requests.current.latest
    const r = await fetch('/api/outreach/settings')
    if (!r.ok) return
    const j: State = await r.json()
    if (request !== requests.current.latest) return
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
      const el = document.getElementById('gmail'), page = el?.closest('main')?.firstElementChild
      const put = () => el?.scrollIntoView({ block: 'start' })
      setTimeout(put, 0)
      if (page && typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(put); ro.observe(page)
        const stop = () => { ro.disconnect(); window.removeEventListener('wheel', stop); window.removeEventListener('touchstart', stop); window.removeEventListener('keydown', stop) }
        window.addEventListener('wheel', stop, { passive: true }); window.addEventListener('touchstart', stop, { passive: true }); window.addEventListener('keydown', stop)
        setTimeout(stop, 3000)
      }
    }
    void Promise.resolve().then(() => {
      if (q === 'connected') { setMsg('Gmail connected.'); setJustConnected(true) }
      else if (q) setMsg('Gmail was not connected. Try again.')
    })
    return () => {
      sequence.latest++
      window.removeEventListener('reply-reading-updated', refreshReplyReading)
    }
  }, [])

  async function saveSender(e: React.FormEvent) {
    e.preventDefault()
    const r = await fetch('/api/outreach/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sender_name: name, postal_address: addr, booking_url: booking }) })
    setMsg(r.ok ? 'Saved.' : (await r.json()).error || 'Could not save')
    if (r.ok) window.dispatchEvent(new Event('sender-updated'))
    void load()
  }
  async function disconnect() {
    const response = await fetch('/api/gmail/disconnect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    if (response.ok) window.dispatchEvent(new Event('reply-reading-updated'))
    else void load()
  }

  const field = 'min-h-11 bg-white border border-black/20 rounded px-4 py-2.5 text-[#111] text-sm'
  return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">Email sending (Gmail)</h2>
      <Caveat className="text-[#555] text-sm mb-4" summary={`Emails go out from your own Gmail after you approve them${s?.autopilot_available ? ' (or on autopilot, if you turn it on)' : ''}. Connecting asks Google only for permission to send; dazl does not ask to read your mailbox.`}>Emails go out from your own Gmail. {s?.autopilot_available ? 'By default each one is sent after you approve it; if you turn on autopilot below, it can send first emails on its own within the limits you set.' : 'Each one is sent only after you approve it and click send.'} Connecting asks Google only for permission to send email as you. {s?.reply_reading_on
          ? 'For new connections, dazl does not ask to read your mailbox. Your account previously granted read access and has accepted the current terms. Replies and delivery-failure notices for dazl outreach are checked. You can disconnect at any time, and reconnecting makes it send-only.'
          : 'dazl does not ask to read your mailbox, so replies and delivery-failure notices arrive in your own Gmail inbox and are not shown in dazl. An account connected earlier with read access keeps it until it is disconnected or reconnected; reconnecting makes it send-only.'}</Caveat>
      {s?.gmail ? (
        <div className="text-sm mb-4">
          <div className="flex items-center justify-between">
            <span>{s.gmail.email} {s.gmail.status === 'active' ? '(connected)' : '(needs reconnecting)'}</span>
            <span className="flex gap-3">
              {s.gmail.status !== 'active' && <a href={GMAIL_EXPLAINER_PATH} className="underline text-[#111]">Reconnect</a>}
              <button onClick={disconnect} className="underline text-[#111]">Disconnect</button>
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
          <p className="text-[#666] text-xs mt-2">Google will ask for permission to send email as you. dazl does not ask to read your mailbox.</p>
          {!s?.google_app_verified && <p className="text-[#666] text-xs mt-2" data-testid="gmail-panel-verification-note">{'One heads-up: dazl is waiting on Google\'s review of its app, so Google first shows a warning that says "Google hasn\'t verified this app". That is expected. The page before Google explains it; on the warning itself, click "Advanced", then "Go to dazl.ai (unsafe)".'}</p>}
        </div>
      )}
      <form onSubmit={saveSender} className="flex flex-col gap-3">
        <input className={field} placeholder="Name recipients see (e.g. Pat Smith, Acme Roofing)" value={name} maxLength={100} onChange={e => setName(e.target.value)} />
        <input className={field} placeholder="Mailing address (required in every email by law)" value={addr} maxLength={300} onChange={e => setAddr(e.target.value)} />
        <input className={field} type="url" placeholder="Booking link, optional (https://cal.com/you or https://calendly.com/you) - included in automatic follow-ups" value={booking} maxLength={300} onChange={e => setBooking(e.target.value)} />
        <button className="btn-ghost px-5 py-2 text-sm w-fit">Save sender details</button>
      </form>
      {s && <p className="text-[#666] text-xs mt-3">Sent today: {s.sent_today ?? s.sent_24h} of {s.daily_cap}. The count starts again at midnight in your account&apos;s time zone (set under Account).</p>}
      {msg && <p className="text-sm text-[#555] mt-2" role="status">{msg}{justConnected && <> <a className="underline text-[#111]" href="/app/outreach">Back to Outreach to send your approved emails</a></>}</p>}
    </div>
  )
}
