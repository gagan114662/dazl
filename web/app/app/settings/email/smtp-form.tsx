'use client'

import { useEffect, useState, type FormEvent } from 'react'

type MailboxStatus = { id: string; username: string }

async function loadMailbox(signal?: AbortSignal): Promise<MailboxStatus | null> {
  const response = await fetch('/api/settings/smtp', { cache: 'no-store', signal })
  if (!response.ok) throw new Error('Mailbox status unavailable')
  return (await response.json()).mailbox
}

export default function SmtpForm() {
  const [password, setPassword] = useState('')
  const [saving, setSaving] = useState(false)
  const [loadingMailbox, setLoadingMailbox] = useState(true)
  const [status, setStatus] = useState('')
  const [mailbox, setMailbox] = useState<MailboxStatus | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    loadMailbox(controller.signal).then(setMailbox).catch(() => {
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
        setMailbox(await loadMailbox())
        setStatus('The mailbox changed. Review the current connection.')
      } else if (response.ok) {
        setMailbox(null)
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
        }),
      })
      const result = await response.json()
      if (response.ok) {
        setMailbox(result.mailbox)
        setStatus('Mailbox connected.')
      } else if (result.error === 'reauth_required') {
        setStatus('Confirm your sign-in before connecting a mailbox.')
      } else if (response.status === 400) {
        setStatus('Check the details. The sign-in must be your full email address.')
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
      <p className="text-sm text-[var(--ink-2)] mb-4">Click Send to send one approved email at a time. This connection only sends email. Check your own inbox for replies and delivery notices.</p>
      {mailbox && <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        <p>Connected mailbox <span className="font-medium">{mailbox.username}</span></p>
        <button type="button" disabled={saving} onClick={disconnect} className="btn-ghost">Disconnect mailbox</button>
        <p className="text-[var(--ink-2)]">If Gmail is also connected and active, dazl sends from Gmail.</p>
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
        <button type="submit" disabled={saving || loadingMailbox} className="btn-primary self-start">
          {saving ? 'Checking…' : mailbox ? 'Use this mailbox' : 'Connect mailbox'}
        </button>
        <p role="status" aria-live="polite" className="empty:hidden">{status}</p>
      </form>
    </section>
  )
}
