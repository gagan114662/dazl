'use client'
import { useState, type FormEvent } from 'react'

// #1647: the resend block for a user staring at "Confirm your email first". It is placed beside that message (sign-in,
// Factory's lane) and on /verify where no link was found. The server answers the same for every well-formed address,
// unknown ones included, so every line here stays conditional: none of them says whether an account exists.
export type ResendState = 'idle' | 'sending' | 'sent' | 'limited' | 'unavailable' | 'bad' | 'uncertain'

// One outcome per server answer; a network failure cannot tell the user anything either way.
export function resendResult(status?: number): ResendState {
  if (status !== undefined && status >= 200 && status < 300) return 'sent'
  if (status === 429) return 'limited'
  if (status === 503) return 'unavailable'
  if (status === 400) return 'bad'
  return 'uncertain'
}

export const resendCopy: Record<Exclude<ResendState, 'idle' | 'sending'>, string> = {
  sent: 'Request received. If an unconfirmed dazl account uses this address, check your inbox and spam folder for the latest confirmation link.',
  limited: 'Too many resend requests. Wait a moment before trying again.',
  unavailable: 'Email delivery is not available right now. Try again later.',
  bad: 'Enter the email address you signed up with.',
  uncertain: 'We could not send that request. Try again in a moment.',
}

export function ResendConfirmation({ email: preset = '', result }: { email?: string; result?: string }) {
  const [address, setAddress] = useState(preset)
  const [state, setState] = useState<ResendState>(result === 'sent' || result === 'limited' || result === 'bad' || result === 'unavailable' ? result : 'idle')
  async function resend(e: FormEvent) {
    e.preventDefault()
    if (state === 'sending') return
    setState('sending')
    let status: number | undefined
    try {
      const r = await fetch('/api/auth/email/send-verification', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: address.trim().toLowerCase() }) })
      status = r.status
    } catch { /* the server could not be reached; the answer stays uncertain */ }
    setState(resendResult(status))
  }
  return (
    <form method="post" action="/api/auth/email/send-verification" onSubmit={resend} className="my-3 flex flex-col gap-2 text-sm text-left">
      <label className="flex flex-col gap-1 text-sm text-dazl-ink" htmlFor="resend-email">Email
        <input id="resend-email" name="email" type="email" autoComplete="email" required className="field" value={address}
          onChange={e => setAddress(e.target.value)} placeholder="you@company.com" />
      </label>
      <button type="submit" disabled={state === 'sending'} className="btn-primary !py-2 text-sm">
        {state === 'sending' ? 'Sending…' : 'Resend confirmation email'}
      </button>
      {(state !== 'idle' && state !== 'sending') && <p role="status" className="text-dazl-muted text-sm">{resendCopy[state]}</p>}
    </form>
  )
}

// #1955: the check-email screen's resend, for the address the page already knows: no second email input.
// Same route, states and copy as ResendConfirmation, so every line stays conditional: none of them says whether an account exists.
export function ResendConfirmationButton({ email }: { email: string }) {
  const [state, setState] = useState<ResendState>('idle')
  async function resend() {
    if (state === 'sending' || !email) return
    setState('sending')
    let status: number | undefined
    try {
      const r = await fetch('/api/auth/email/send-verification', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: email.trim().toLowerCase() }) })
      status = r.status
    } catch { /* the server could not be reached; the answer stays uncertain */ }
    setState(resendResult(status))
  }
  return (
    <span className="flex flex-col items-center gap-2 text-sm">
      <button type="button" onClick={resend} disabled={state === 'sending'} className="underline underline-offset-4 min-h-11 min-w-11 inline-flex items-center">
        {state === 'sending' ? 'Sending…' : 'Resend the email'}
      </button>
      {(state !== 'idle' && state !== 'sending') && <p role="status" className="text-dazl-muted text-sm">{resendCopy[state]}</p>}
    </span>
  )
}
