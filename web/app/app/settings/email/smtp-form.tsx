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

  const field = 'rounded border border-[var(--line)] bg-white px-3 min-h-11'
  return (
    <section aria-labelledby="smtp-title" className="card p-6 mb-4">
      <h2 id="smtp-title" className="font-semibold mb-1">Send from your own mailbox</h2>
      <p className="text-sm text-[#555] mb-4">Approved emails go out from your own address, one at a time, after you click Send. Use an app password from your email account&apos;s security settings, not your normal password. dazl checks it over an encrypted connection and stores it encrypted. dazl does not read your mailbox, so replies come to your inbox as usual.</p>
      {mailbox && <div className="mb-4 flex flex-wrap items-center gap-3 text-sm">
        <p>Sending from <span className="font-medium">{mailbox.username}</span></p>
        <button type="button" disabled={saving} onClick={disconnect} className="btn-ghost">Disconnect mailbox</button>
      </div>}
      <form method="post" onSubmit={submit} className="flex max-w-sm flex-col gap-3 text-sm">
        {mailbox && <p className="text-[#555]">To use a different mailbox, enter its details below.</p>}
        <label className="flex flex-col gap-1">Email address
          <input name="username" type="email" required maxLength={320} autoComplete="email" inputMode="email" className={field} />
        </label>
        <label className="flex flex-col gap-1">App password
          <input type="password" required maxLength={1024} autoComplete="new-password" value={password}
            onChange={event => setPassword(event.target.value)} className={field} />
        </label>
        <label className="flex flex-col gap-1">Outgoing mail server
          <input name="host" required maxLength={253} autoCapitalize="none" spellCheck={false} className={field} />
          <span className="text-xs text-[#666]">Your email provider&apos;s help pages list it as the SMTP server.</span>
        </label>
        <label className="flex flex-col gap-1">Port
          <select name="port" defaultValue="587" className={field}>
            <option value="587">587 (most providers)</option>
            <option value="465">465</option>
          </select>
        </label>
        <button type="submit" disabled={saving || loadingMailbox} className="btn-primary self-start">
          {saving ? 'Checking…' : mailbox ? 'Use this mailbox' : 'Connect mailbox'}
        </button>
        <p role="status" aria-live="polite">{status}</p>
      </form>
    </section>
  )
}
