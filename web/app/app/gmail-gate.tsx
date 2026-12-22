'use client'
import { useEffect, useState } from 'react'
import { GMAIL_EXPLAINER_PATH } from '@/lib/auth-google-explainer'
import { replyReadingState, type RepliesViewInput } from '@/lib/outreach/replies-view'
import { Icon } from './ui/icons'

interface RepliesInfo extends RepliesViewInput { available: boolean; consent: { version: string; text: string[]; accepted: boolean } }

// Inline notice for pages that need Gmail reply access. The inbox may need a refresh after a change in another tab. The connect is send-only
// (#1603), so a mailbox without the old read grant is told plainly that replies are not read here; one that still has
// it (connected before #1603) is sent to Settings to accept the reply-reading terms. A workspace that sends from its own
// mailbox (app password, #2122) is told about that mailbox, never about Gmail.
// ownMailboxNote: what else the page has to say to such a workspace.
export default function GmailGate({ intro, ownMailboxNote }: { intro: string; ownMailboxNote?: string }) {
  const [i, setI] = useState<RepliesInfo | null | undefined>(undefined)
  // #1603 (Qodo): the unverified-app note below is only true until Google verifies the app; the settings
  // read carries that state (googleAppVerified on the server), so the note retires itself like the
  // connect page's does. Until the read lands, the note shows: the pre-verification default.
  const [verified, setVerified] = useState(false)
  useEffect(() => {
    if (i !== undefined) return
    let live = true
    void fetch('/api/outreach/replies', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(data => {
      if (live) setI(typeof data?.available === 'boolean' && (!data.available ||
        (typeof data?.consent?.accepted === 'boolean' && typeof data?.read_granted === 'boolean')) ? data : null)
    }).catch(() => { if (live) setI(null) })
    return () => { live = false }
  }, [i])
  useEffect(() => { fetch('/api/outreach/settings').then(r => r.ok ? r.json() : null).then(j => setVerified(j?.google_app_verified === true)).catch(() => {}) }, [])
  if (i === undefined) return <p role="status" className="text-sm text-[var(--ink-2)]">Checking your reply settings…</p>
  if (!i) return (
    <div className="card p-6 text-sm text-[var(--ink-2)]">
      <p role="alert">We couldn’t load your reply settings. {intro}</p>
      <div className="flex flex-wrap items-center gap-4 mt-4">
        <button type="button" className="btn-ghost min-h-11" onClick={() => setI(undefined)}>Try again</button>
        <a className="inline-flex items-center min-h-11 underline underline-offset-2" href="/app/settings#replies">Open Settings</a>
      </div>
    </div>
  )
  // Gmail is not wired up on this deployment yet: say so honestly instead of rendering nothing.
  if (!i.available) return (
    <div className="card p-6 text-sm text-[#555]">
      Reply reading is unavailable. Check the mailbox you sent from for replies and delivery notices.
    </div>
  )
  const state = replyReadingState(i)
  if (state === 'own_mailbox' || state === 'own_mailbox_send_only') {
    const [title, text, href, link] = state === 'own_mailbox_send_only'
      ? ['Check replies in your own mailbox', 'dazl sends from your mailbox but does not read it, so replies and delivery notices arrive only there. To see replies here, connect it again in Settings with its incoming mail server filled in, then turn on reply reading.', '/app/settings#gmail', 'Add the incoming mail server']
      : i.consent.accepted
        ? ['Reply reading is on', 'dazl reads replies to the emails it sends from your own mailbox and shows them in the Inbox.', '/app/inbox', 'Open Inbox']
        : ['Reply reading is off', 'Your mailbox is connected, but dazl does not read replies until you turn reply reading on. Until then, look for replies and delivery notices in your own mailbox.', '/app/settings#replies', 'Turn on reply reading in Settings']
    return (
      <div className="card max-w-xl p-6 text-sm text-[var(--ink-2)]" data-testid="own-mailbox-notice">
        <Icon name="inbox" className="w-6 h-6 mb-4 text-[var(--rust)]" />
        <h2 className="text-xl font-semibold mb-2 text-[var(--ink)]">{title}</h2>
        <p>{text}</p>
        {ownMailboxNote && <p className="mt-2">{ownMailboxNote}</p>}
        <a href={href} className="btn-primary min-h-11 mt-5">{link}</a>
      </div>
    )
  }
  if (i.gmail_status === 'needs_reconnect') return (
    <div className="card p-6 text-sm text-[var(--ink-2)]">
      <h2 className="text-xl font-semibold mb-2 text-[var(--ink)]">Gmail needs to reconnect</h2>
      <p>Sending through Gmail is paused. Check Gmail for replies.</p>
      <a className="btn-ghost min-h-11 mt-4" href={GMAIL_EXPLAINER_PATH}>Review Gmail permissions</a>
    </div>
  )
  if (i.consent.accepted && i.read_granted) return (
    <p className="text-sm">Reply reading is on. <button className="btn-ghost min-h-11" type="button" onClick={() => window.location.reload()}>Refresh this page</button></p>
  )
  if (i.read_granted) return (
    <div className="card p-6 text-sm text-[#555]">
      Reply reading is off for this mailbox. <a className="underline underline-offset-2" href="/app/settings#replies">Turn it on in Settings</a>
    </div>
  )
  return (
    <div className="card max-w-xl p-6 text-sm text-[var(--ink-2)]" data-testid="gmail-send-only">
      <Icon name="inbox" className="w-6 h-6 mb-4 text-[var(--rust)]" />
      <h2 className="text-xl font-semibold mb-2 text-[var(--ink)]">Check replies in Gmail</h2>
      <p>dazl connects to Gmail send-only, so it does not read replies. Look for replies and delivery notices in the account you sent from.</p>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 mt-5">
        <a href="https://mail.google.com/" target="_blank" rel="noopener noreferrer" className="btn-primary min-h-11">Open Gmail<span className="sr-only"> in a new tab</span></a>
        <a href={GMAIL_EXPLAINER_PATH} className="inline-flex items-center min-h-11 underline underline-offset-4">Gmail setup and permissions</a>
      </div>
      {!verified && <p className="mt-2" data-testid="gmail-gate-verification-note">{'dazl is waiting on Google\'s review. If you connect Gmail, expect an unverified app warning.'}</p>}
    </div>
  )
}
