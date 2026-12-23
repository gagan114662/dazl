'use client'
import { useEffect, useState } from 'react'
import { GMAIL_EXPLAINER_PATH } from '@/lib/auth-google-explainer'
import { CONSENT_NEEDED_NOTICE, performReplyAction, replyReadingState, type GmailStatus } from '@/lib/outreach/replies-view'

interface Info { available: boolean; gmail_connected: boolean; gmail_status?: GmailStatus; consent: { version: string; text: string[]; accepted: boolean }; bounce_scan: { version: string; text: string[]; accepted: boolean }; read_granted: boolean; mailbox_reads?: boolean; own_mailbox?: boolean; followups_enabled: boolean; autopilot_available?: boolean; autopilot_on: boolean; inbound: { from_email: string; excerpt: string; classification: string; received_at: number }[] }

export default function RepliesPanel() {
  const [i, setI] = useState<Info | null>(null)
  const [msg, setMsg] = useState('')
  // The server's current state, or null when it cannot be read. A failed reload after an action leaves the old status on
  // screen, which could still say "on" after a revoke, so that case is flagged and the controls are replaced by a notice.
  const [stale, setStale] = useState(false)
  useEffect(() => {
    let alive = true
    let latest = 0
    async function load(refresh: boolean) {
      const request = ++latest
      try {
        const response = await fetch('/api/outreach/replies')
        if (!response.ok) {
          if (refresh && alive && request === latest) setStale(true)
          return
        }
        const info: Info = await response.json()
        if (!alive || request !== latest) return
        setI(info)
        setStale(false)
      } catch {
        if (refresh && alive && request === latest) setStale(true)
      }
    }
    void load(false)
    const refresh = () => void load(true)
    window.addEventListener('reply-reading-updated', refresh)
    return () => {
      alive = false
      window.removeEventListener('reply-reading-updated', refresh)
    }
  }, [])
  async function act(action: string, version?: string) {
    const res = await performReplyAction(fetch, action, version ?? i?.consent.version)
    setMsg(res.message)
    window.dispatchEvent(new Event('reply-reading-updated'))
  }
  if (!i || !i.available) return null
  const state = replyReadingState(i)
  if (stale) return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">Replies and follow-ups</h2>
      <p className="text-sm text-[#555]" role="status">Could not confirm the current reply-reading status. Reload the page to see it before changing anything.</p>
      {msg && <p className="text-sm text-[#555] mt-2">{msg}</p>}
    </div>
  )
  return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">Replies and follow-ups</h2>
      <p className="text-[#555] text-sm mb-3">Lets dazl stop emailing people who unsubscribe or bounce, and follow up with people who replied with interest. Needs read access to the threads dazl started.</p>
      {state === 'own_mailbox' ? (
        <div className="text-sm space-y-2">
          <p className="text-[#555]">{i.consent.accepted ? 'dazl reads replies to the emails it sends from your own mailbox. How the last read went is shown with that mailbox on this page.' : 'Reading replies: off.'}</p>
          {i.consent.accepted ? (
            <div className="flex gap-4">
              <button className="underline underline-offset-2 min-h-11" onClick={() => act('sync')}>Check replies now</button>
              <button className="underline underline-offset-2 min-h-11" onClick={() => act('revoke')}>Stop reading replies</button>
            </div>
          ) : <>
            {/* operators may turn it on and off (send permission) without the mailbox form, which needs configure */}
            <ul className="list-disc pl-5 text-[#555]">{i.consent.text.map((t, k) => <li key={k}>{t}</li>)}</ul>
            <button className="btn-primary" onClick={() => act('consent', i.consent.version)}>Turn on reply reading</button>
          </>}
        </div>
      ) : state === 'own_mailbox_send_only' ? (
        <div className="text-sm space-y-2">
          <p className="text-[#555]">Reading replies: off. Your mailbox is connected for sending only, so replies and delivery-failure notices arrive only there. To let dazl read them, connect it again under Send from your own mailbox with its incoming mail server filled in.</p>
        </div>
      ) : state === 'needs_reconnect' ? (
        <div className="text-sm space-y-2">
          <p className="text-[#555]">Gmail needs to be reconnected. dazl can&apos;t read replies or send until you reconnect.</p>
          <p className="text-[#555]">Reconnecting is send-only: dazl no longer asks Google for read access, so reply reading stays off afterwards.</p>
          <a className="btn-primary inline-block" href={GMAIL_EXPLAINER_PATH}>Reconnect Gmail</a>
        </div>
      ) : state === 'disconnected' ? (
        <div className="text-sm space-y-2">
          <p className="text-[#555]">Reply reading is not available for new Gmail connections: dazl connects send-only. Replies and delivery-failure notices arrive in your own Gmail inbox.</p>
          <a className="btn-primary inline-block" href={GMAIL_EXPLAINER_PATH}>Connect Gmail</a>
        </div>
      ) : state === 'read_scope_missing' ? (
        <div className="text-sm space-y-2">
          <p className="text-[#555]">Gmail is connected send-only, so dazl does not read replies. Replies and delivery-failure notices arrive in your own Gmail inbox.</p>
        </div>
      ) : state === 'consent_needed' ? (
        <div className="text-sm space-y-2">
          <p className="text-[#555]">{CONSENT_NEEDED_NOTICE}</p>
          <ul className="list-disc pl-5 text-[#555]">{i.consent.text.map((t, k) => <li key={k}>{t}</li>)}</ul>
          <button className="btn-primary" onClick={() => act('consent', i.consent.version)}>Turn on reply reading</button>
        </div>
      ) : (
        <div className="text-sm space-y-2">
          <div>Reading replies: on. {i.autopilot_available === false ? 'Automatic follow-ups are not available during the beta: you write and send every reply yourself.' : `Follow-ups: ${i.followups_enabled ? 'on' : 'off'}. Up to 2 follow-ups, only to people who showed interest, never after they opt out.`}</div>
          <div className="flex gap-4">
            <button className="underline underline-offset-2" onClick={() => act('sync')}>Check replies now</button>
            {i.followups_enabled ? <button className="underline underline-offset-2" onClick={() => act('followups_off')}>Turn off follow-ups</button> : i.autopilot_available === false ? null : <button className="underline underline-offset-2" disabled={!i.autopilot_on} onClick={() => act('followups_on')}>{i.autopilot_on ? 'Turn on follow-ups' : 'Turn on autopilot first'}</button>}
            <button className="underline underline-offset-2" onClick={() => act('revoke')}>Stop reading replies</button>
          </div>
        </div>
      )}
      {(state === 'on' || state === 'consent_needed') && (
        <div className="mt-4 border-t border-black/10 pt-4 text-sm space-y-2">
          <h3 className="font-medium">Delivery-failure scan</h3>
          {i.bounce_scan.accepted ? (
            <>
              <p className="text-[#555]">On. dazl scans for delivery-failure notices and stops emailing an address only when a notice verifiably matches an email dazl sent.</p>
              <button className="underline underline-offset-2" onClick={() => act('bounce_scan_off')}>Turn off the delivery-failure scan</button>
            </>
          ) : (
            <>
              <p className="text-[#555]">Off. This is separate from reply reading above; turning it on does not change reply reading.</p>
              <ul className="list-disc pl-5 text-[#555]">{i.bounce_scan.text.map((t, k) => <li key={k}>{t}</li>)}</ul>
              <button className="underline underline-offset-2" onClick={() => act('bounce_scan_on', i.bounce_scan.version)}>Turn on the delivery-failure scan</button>
            </>
          )}
        </div>
      )}
      {msg && <p className="text-sm text-[#555] mt-2">{msg}</p>}
      {i.inbound.length > 0 && <details className="mt-3 text-sm"><summary className="cursor-pointer text-[#555]">Recent replies ({i.inbound.length})</summary><ul className="mt-2 text-xs text-[#555] space-y-1">{i.inbound.map((m, n) => <li key={n}>{new Date(m.received_at * 1000).toLocaleString()}: {m.from_email}, {m.classification.replace(/_/g, ' ')}: {m.excerpt}</li>)}</ul></details>}
    </div>
  )
}
