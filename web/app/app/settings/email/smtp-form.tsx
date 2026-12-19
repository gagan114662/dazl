'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { performReplyAction } from '@/lib/outreach/replies-view'

type MailboxStatus = { id: string; username: string }
// The mailbox's incoming server, when it was saved with one (Refs #2122): where replies are read from, how the last read
// went (a stored reason, turned into a sentence below, never shown as it is) and when mail was last read in full.
type Incoming = { host: string; state: string | null; read_at: number | null }
type Consent = { version: string; text: string[]; accepted: boolean }
type Loaded = { mailbox: MailboxStatus | null; incoming: Incoming | null; consent: Consent | null }
const NONE: Loaded = { mailbox: null, incoming: null, consent: null }

async function loadMailbox(signal?: AbortSignal): Promise<Loaded> {
  const response = await fetch('/api/settings/smtp', { cache: 'no-store', signal })
  if (!response.ok) throw new Error('Mailbox status unavailable')
  const body = await response.json()
  const incoming: Incoming | null = body.imap ?? null
  if (!incoming) return { mailbox: body.mailbox, incoming: null, consent: null }
  // Reading is behind the workspace's one reply-reading consent, the same one Gmail reply reading uses.
  const replies = await fetch('/api/outreach/replies', { cache: 'no-store', signal })
  if (!replies.ok) throw new Error('Mailbox status unavailable')
  return { mailbox: body.mailbox, incoming, consent: (await replies.json()).consent ?? null }
}

function readingLine(incoming: Incoming, consent: Consent | null): string {
  if (!consent?.accepted) return 'Reading replies: off. dazl reads nothing in this mailbox until you turn reply reading on.'
  if (incoming.state === 'sign_in') return 'Reading replies: stopped. The mailbox refused the app password on the last try. Connect the mailbox again with a new app password.'
  if (incoming.state && incoming.state !== 'ok') return 'Reading replies: not working. dazl could not read the incoming mail server on its last try and will try again. If this stays, check the server name and connect the mailbox again.'
  return incoming.read_at ? `Reading replies: on. Last read ${new Date(incoming.read_at * 1000).toLocaleString()}.` : 'Reading replies: on. The first read has not happened yet.'
}

export default function SmtpForm() {
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [loadingMailbox, setLoadingMailbox] = useState(true)
  const [status, setStatus] = useState('')
  const [loaded, setLoaded] = useState<Loaded>(NONE)
  const { mailbox, incoming, consent } = loaded
  useEffect(() => {
    const controller = new AbortController()
    loadMailbox(controller.signal).then(setLoaded).catch(() => {
      if (!controller.signal.aborted) setStatus('Could not load mailbox status.')
    }).finally(() => {
      if (!controller.signal.aborted) setLoadingMailbox(false)
    })
    return () => controller.abort()
  }, [])

  async function disconnect() {
    if (!mailbox) return
    setSaving(true)
    setStatus('')
    try {
      const response = await fetch('/api/settings/smtp', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: mailbox.id }),
      })
      if (response.status === 409) {
        setLoaded(await loadMailbox())
        setStatus('The mailbox changed. Review the current connection.')
      } else if (response.ok) {
        setLoaded(NONE)
        setStatus('Mailbox disconnected.')
      } else {
        const result = await response.json()
        setStatus(result.error === 'reauth_required'
          ? 'Confirm your sign-in before disconnecting the mailbox.'
          : 'Could not disconnect the mailbox.')
      }
    } catch {
      setStatus('Could not disconnect the mailbox. Try again.')
    } finally {
      setSaving(false)
    }
  }

  // Turning reply reading on or off for this mailbox: the workspace's read consent, recorded by the same endpoint the
  // Replies and follow-ups panel uses. The status shown afterwards is reloaded from the server, never assumed.
  async function reading(action: 'consent' | 'revoke') {
    if (saving) return
    setSaving(true)
    setStatus('')
    const result = await performReplyAction(fetch, action, consent?.version)
    try {
      setLoaded(await loadMailbox())
      setStatus(result.message || (action === 'consent' ? 'Reply reading is on.' : 'Reply reading is off.'))
    } catch {
      setStatus('Could not load mailbox status.')
    } finally {
      window.dispatchEvent(new Event('reply-reading-updated'))
      setSaving(false)
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (loadingMailbox || saving) return
    const fields = new FormData(event.currentTarget)
    setSaving(true)
    setStatus('')
    try {
      const response = await fetch('/api/settings/smtp', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          host: fields.get('host'),
          port: Number(fields.get('port')),
          username: fields.get('username'),
          password,
          imapHost: fields.get('imapHost'),
        }),
      })
      const result = await response.json()
      if (response.ok) {
        setLoaded(await loadMailbox().catch(() => ({ mailbox: result.mailbox, incoming: result.imap ?? null, consent: null })))
        setStatus('Mailbox connected.')
      } else if (result.error === 'reauth_required') {
        setStatus('Confirm your sign-in before connecting a mailbox.')
      } else if (response.status === 400) {
        setStatus('Check the details. The sign-in must be your full email address.')
      } else if (result.part === 'incoming') {
        setStatus('dazl could sign in to send, but not to the incoming mail server, so nothing was saved. Check its name, or leave it empty to connect for sending only.')
      } else {
        setStatus('dazl could not sign in to that mailbox, so nothing was saved. Check the server, email address and app password.')
      }
    } catch {
      setStatus('Could not connect the mailbox. Try again.')
    } finally {
      setPassword('')
      setSaving(false)
    }
  }

  const field = 'field min-w-0 w-full min-h-11'
  return (
    <section aria-labelledby="smtp-title" className="card p-6 mb-4">
      <h3 id="smtp-title" className="font-semibold mb-1">Send from your own mailbox</h3>
      <p className="text-sm text-[var(--ink-2)] mb-4">Click Send to send one approved email at a time. {incoming ? 'dazl can also read replies and delivery notices for the emails it sends from this mailbox.' : 'This connection only sends email. Check your own inbox for replies and delivery notices.'}</p>
      {mailbox && <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        <p>Connected mailbox <span className="font-medium">{mailbox.username}</span></p>
        <button type="button" disabled={saving} onClick={disconnect} className="btn-ghost">Disconnect mailbox</button>
        <p className="text-[var(--ink-2)]">If Gmail is also connected and active, dazl sends from Gmail.</p>
      </div>}
      {mailbox && incoming && <div className="mb-4 text-sm" data-testid="smtp-reply-reading">
        <p role="status">{readingLine(incoming, consent)}</p>
        {consent && !consent.accepted && <>
          <ul className="list-disc pl-5 mt-2 text-[var(--ink-2)]">
            {consent.text.map((line, n) => <li key={n}>{line}</li>)}
            <li>To find them in this mailbox, dazl looks at the sender and message-reference lines of new mail in the inbox. It downloads only replies to its own emails and delivery-failure notices, keeps nothing about other mail, and never marks, moves or deletes anything.</li>
          </ul>
          <button type="button" disabled={saving} onClick={() => reading('consent')} className="btn-primary mt-3">Turn on reply reading</button>
        </>}
        {consent?.accepted && <button type="button" disabled={saving} onClick={() => reading('revoke')} className="btn-ghost mt-2">Stop reading replies</button>}
      </div>}
      <form method="post" onSubmit={submit} className="flex flex-col gap-4 text-sm">
        {mailbox && <p className="text-[#555]">To use a different mailbox, enter its details below.</p>}
        <label className="flex flex-col gap-1">Email address
          <input name="username" type="email" required maxLength={320} autoComplete="email" inputMode="email" className={field} />
        </label>
        <div>
          <label className="block mb-1" htmlFor="smtp-password">App password</label>
          <input id="smtp-password" aria-describedby="smtp-password-help" type="password" required maxLength={1024} autoComplete="new-password" value={password}
            onChange={event => setPassword(event.target.value)} className={field} />
          <p id="smtp-password-help" className="mt-1 text-xs text-[var(--ink-2)]">Create an app password in your email account’s security settings. Never enter your regular password here. dazl checks the app password over an encrypted connection and stores it encrypted.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(12rem,auto)]">
          <div>
            <label className="block mb-1" htmlFor="smtp-host">Outgoing mail server</label>
            <input id="smtp-host" aria-describedby="smtp-host-help" name="host" required maxLength={253} autoCapitalize="none" spellCheck={false} className={field} />
            <p id="smtp-host-help" className="mt-1 text-xs text-[var(--ink-2)]">Look up “SMTP server” in your email provider’s help pages.</p>
          </div>
          <label className="flex flex-col gap-1">Port
            <select name="port" defaultValue="587" className={field}>
              <option value="587">587 (most providers)</option>
              <option value="465">465</option>
            </select>
          </label>
        </div>
        <div>
          <label className="block mb-1" htmlFor="smtp-incoming">Incoming mail server (optional)</label>
          <input id="smtp-incoming" aria-describedby="smtp-incoming-help" name="imapHost" maxLength={253} autoCapitalize="none" spellCheck={false} className={field} />
          <p id="smtp-incoming-help" className="mt-1 text-xs text-[var(--ink-2)]">Add it to let dazl read replies and delivery notices for the emails it sends from this mailbox, with the same email address and app password. Look up “IMAP server” in your email provider’s help pages. dazl connects on port 993 and never marks, moves or deletes your mail. Leave it empty to only send.</p>
        </div>
        <button type="submit" disabled={saving || loadingMailbox} className="btn-primary self-start">
          {saving ? 'Checking…' : mailbox ? 'Use this mailbox' : 'Connect mailbox'}
        </button>
        <p role="status" aria-live="polite" className="empty:hidden">{status}</p>
      </form>
    </section>
  )
}
