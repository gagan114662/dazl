'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useState, type FormEvent } from 'react'
import { performReplyAction } from '@/lib/outreach/replies-view'
import { imapProblemLine } from '@/lib/email/imap-state-copy'
import { connectFailure, microsoftReturnLine } from '@/lib/email/provider-notes'

// sign_in: how the mailbox was connected, an app password or Microsoft sign-in (Refs #2402)
type MailboxStatus = { id: string; username: string; sign_in?: 'app_password' | 'microsoft' }
// The mailbox's incoming server, when it was saved with one (Refs #2122): where replies are read from, how the last read
// went (a stored reason, turned into a sentence below, never shown as it is) and when mail was last read in full.
type Incoming = { host: string; state: string | null; read_at: number | null }
type Consent = { version: string; text: string[]; accepted: boolean }
// microsoft: this server offers Microsoft sign-in (Refs #2402)
type Loaded = { mailbox: MailboxStatus | null; incoming: Incoming | null; consent: Consent | null; microsoft?: boolean }
const NONE: Loaded = { mailbox: null, incoming: null, consent: null }

async function loadMailbox(signal?: AbortSignal): Promise<Loaded> {
  const response = await fetch('/api/settings/smtp', { cache: 'no-store', signal })
  if (!response.ok) throw new Error('Mailbox status unavailable')
  const body = await response.json()
  const incoming: Incoming | null = body.imap ?? null
  const microsoft = body.microsoft === true
  if (!incoming) return { mailbox: body.mailbox, incoming: null, consent: null, microsoft }
  // Reading is behind the workspace's one reply-reading consent, the same one Gmail reply reading uses.
  const replies = await fetch('/api/outreach/replies', { cache: 'no-store', signal })
  if (!replies.ok) throw new Error('Mailbox status unavailable')
  return { mailbox: body.mailbox, incoming, consent: (await replies.json()).consent ?? null, microsoft }
}

// A reload that failed is not an answer: reading may still be on, so the form never says it is off then.
const UNKNOWN_LINE = 'Could not confirm whether reply reading is on. Reload the page before changing it.'
function readingLine(incoming: Incoming, consent: Consent | null, signIn: MailboxStatus['sign_in']): string {
  if (!consent?.accepted) return 'Reading replies: off. dazl reads nothing in this mailbox until you turn reply reading on.'
  // the same sentence the Inbox shows: what happened, what is on hold, what to do
  const problem = imapProblemLine(incoming.state, signIn)
  if (problem) return problem
  return incoming.read_at ? `Reading replies: on. Last read ${new Date(incoming.read_at * 1000).toLocaleString()}.` : 'Reading replies: on. The first read has not happened yet.'
}

export default function SmtpForm() {
  const router = useRouter()
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [loadingMailbox, setLoadingMailbox] = useState(true)
  const [status, setStatus] = useState('')
  const [loaded, setShown] = useState<Loaded>(NONE)
  const [unknown, setUnknown] = useState(false) // the last reload failed: the consent shown may be out of date
  // The typed incoming host belongs to one mailbox and one loaded settings snapshot.
  const [confirmation, setConfirmation] = useState<{ username: string; host: string; snapshot: Loaded } | null>(null)
  const setLoaded = (l: Loaded) => { setShown(l); setUnknown(false) }
  const { mailbox, incoming, consent } = loaded
  // The form below saves an app-password mailbox; a Microsoft sign-in's incoming server does not take an app password
  const kept = mailbox?.sign_in === 'microsoft' ? null : incoming
  // Loaded once, and again whenever another panel changes reply reading; only the newest load is shown.
  useEffect(() => {
    const controller = new AbortController()
    let latest = 0
    const load = (first: boolean) => {
      const n = ++latest
      loadMailbox(controller.signal).then(l => { if (n === latest) { setShown(l); setUnknown(false) } }).catch(() => {
        if (controller.signal.aborted || n !== latest) return
        if (first) setStatus('Could not load mailbox status.'); else setUnknown(true)
      }).finally(() => {
        if (first && !controller.signal.aborted) setLoadingMailbox(false)
      })
    }
    load(true)
    // Microsoft's sign-in page sends the person back here with one word saying how it went (Refs #2402)
    const returned = microsoftReturnLine(new URLSearchParams(window.location.search).get('microsoft'))
    if (returned) void Promise.resolve().then(() => setStatus(returned))
    const refresh = () => load(false)
    window.addEventListener('reply-reading-updated', refresh)
    return () => { controller.abort(); window.removeEventListener('reply-reading-updated', refresh) }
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
        setLoaded({ ...NONE, microsoft: loaded.microsoft })
        setStatus('Mailbox disconnected.')
        router.refresh()
        window.dispatchEvent(new Event('reply-reading-updated'))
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

  // Stops reading from this mailbox and forgets its incoming server. Sending stays connected.
  async function removeIncoming() {
    if (!mailbox || saving) return
    setSaving(true)
    setStatus('')
    try {
      const response = await fetch('/api/settings/smtp', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: mailbox.id, part: 'incoming' }),
      })
      setLoaded(await loadMailbox())
      if (response.ok) router.refresh()
      setStatus(response.ok ? 'Incoming server removed. This mailbox now only sends.' : response.status === 409 ? 'The mailbox changed. Review the current connection.' : 'Could not remove the incoming server.')
    } catch {
      setStatus('Could not remove the incoming server. Try again.')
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
          imapHostConfirmed: confirmation?.snapshot === loaded && confirmation.username === fields.get('username') &&
            confirmation.host === fields.get('imapHost'),
        }),
      })
      const result = await response.json()
      if (response.ok) {
        try { setLoaded(await loadMailbox()) } catch {
          setShown({ mailbox: result.mailbox, incoming: result.imap ?? null, consent: null, microsoft: loaded.microsoft }); setUnknown(true)
        }
        setConfirmation(null)
        setStatus('Mailbox connected.')
        router.refresh()
        window.dispatchEvent(new Event('reply-reading-updated'))
      } else if (result.error === 'incoming_server_from_other_mailbox') {
        setStatus(`${String(fields.get('imapHost'))} is the incoming server saved for ${result.saved_for}. To use it with this address, type it in again; otherwise clear the field.`)
      } else if (result.error === 'reauth_required') {
        setStatus('Confirm your sign-in before connecting a mailbox.')
      } else if (response.status === 400) {
        setStatus('Check the details. The sign-in must be your full email address.')
      } else if (response.status === 422) {
        const part = result.part === 'incoming' ? 'incoming' : 'outgoing'
        setStatus(connectFailure(part, String((part === 'incoming' && (fields.get('imapHost') || incoming?.host)) || fields.get('host') || ''), loaded.microsoft === true))
      } else {
        setStatus('Could not connect the mailbox. Try again.')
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
      {loaded.microsoft && <div className="mb-4 text-sm" data-testid="microsoft-sign-in">
        <p className="font-medium">Outlook.com or Microsoft 365</p>
        <p className="text-[var(--ink-2)] mt-1">Sign in with Microsoft instead of using an app password. Microsoft asks you to let dazl send email as you and read your mailbox. dazl reads nothing until you turn reply reading on, and then only replies and delivery notices for the emails it sent.</p>
        <a href="/api/microsoft/connect" className="btn-primary mt-3 inline-flex items-center min-h-11">{mailbox?.sign_in === 'microsoft' ? 'Sign in with Microsoft again' : 'Sign in with Microsoft'}</a>
      </div>}
      {mailbox && <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        <p>Connected mailbox <span className="font-medium">{mailbox.username}</span>{mailbox.sign_in === 'microsoft' ? ', signed in with Microsoft' : ''}</p>
        <button type="button" disabled={saving} onClick={disconnect} className="btn-ghost">Disconnect mailbox</button>
        <p className="text-[var(--ink-2)]">If Gmail is also connected and active, dazl sends from Gmail.</p>
      </div>}
      {mailbox && incoming && <div className="mb-4 text-sm" data-testid="smtp-reply-reading">
        <p role="status">{unknown ? UNKNOWN_LINE : readingLine(incoming, consent, mailbox.sign_in)}</p>
        {!unknown && consent && !consent.accepted && <>
          <ul className="list-disc pl-5 mt-2 text-[var(--ink-2)]">
            {consent.text.map((line, n) => <li key={n}>{line}</li>)}
            <li>To find them in this mailbox, dazl looks at the sender and message-reference lines of new mail in the inbox. It downloads only replies to its own emails and delivery-failure notices, keeps nothing about other mail, and never marks, moves or deletes anything.</li>
          </ul>
          <button type="button" disabled={saving} onClick={() => reading('consent')} className="btn-primary mt-3">Turn on reply reading</button>
        </>}
        <p className="mt-1 text-[var(--ink-2)]">Incoming mail server <span className="font-medium">{incoming.host}</span></p>
        <div className="mt-2 flex flex-wrap gap-3">
          {!unknown && consent?.accepted && <button type="button" disabled={saving} onClick={() => reading('revoke')} className="btn-ghost">Stop reading replies</button>}
          <button type="button" disabled={saving} onClick={removeIncoming} className="btn-ghost">Remove incoming server</button>
        </div>
      </div>}
      <form method="post" onSubmit={submit} className="flex flex-col gap-4 text-sm">
        {mailbox && <p className="text-[#555]">To use a different mailbox, enter its details below.</p>}
        <label className="flex flex-col gap-1">Email address
          <input name="username" type="email" onChange={() => setConfirmation(null)} required maxLength={320} autoComplete="email" inputMode="email" className={field} />
        </label>
        <div>
          <label className="block mb-1" htmlFor="smtp-password">App password</label>
          <input id="smtp-password" aria-describedby="smtp-password-help" type="password" required maxLength={1024} autoComplete="new-password" value={password}
            onChange={event => setPassword(event.target.value)} className={field} />
          <ul className="mt-1 mb-1 list-disc pl-5 text-xs text-[var(--ink-2)]">
            <li>Gmail: needs 2-Step Verification. Outgoing server smtp.gmail.com, incoming server imap.gmail.com. A work or school account may not allow app passwords.</li>
            <li>{loaded.microsoft
              ? 'Outlook and Microsoft 365: use Sign in with Microsoft above. Microsoft does not accept app passwords for reading mail.'
              : 'Outlook and Microsoft 365: Microsoft does not accept app passwords for reading mail. Outlook.com cannot be connected this way, and Microsoft 365 can send only if its administrator allows it.'}</li>
          </ul>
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
          <input id="smtp-incoming" aria-describedby="smtp-incoming-help" name="imapHost" key={kept?.host ?? ''} defaultValue={kept?.host ?? ''} onChange={event => {
            const input = event.currentTarget
            const username = input.form?.elements.namedItem('username')
            setConfirmation(username instanceof HTMLInputElement && username.value && input.value
              ? { username: username.value, host: input.value, snapshot: loaded } : null)
          }} maxLength={253} autoCapitalize="none" spellCheck={false} className={field} />
          <p id="smtp-incoming-help" className="mt-1 text-xs text-[var(--ink-2)]">Add it to let dazl read replies and delivery notices for the emails it sends from this mailbox, with the same email address and app password. Look up “IMAP server” in your email provider’s help pages. dazl connects on port 993 and never marks, moves or deletes your mail. It reads replies that arrive after you turn this on (and the week before); older mail, mail outside the inbox (spam or another folder) and mail moved into the inbox later are not read. {kept ? 'Saving keeps this server. To stop reading, use Remove incoming server above.' : 'Leave it empty to only send.'}</p>
        </div>
        <button type="submit" disabled={saving || loadingMailbox} className="btn-primary self-start">
          {saving ? 'Checking…' : mailbox ? 'Use this mailbox' : 'Connect mailbox'}
        </button>
        <p role="status" aria-live="polite" className="empty:hidden">{status}</p>
      </form>
    </section>
  )
}
