'use client'
import { useEffect, useRef, useState } from 'react'
import { verifyResult, verifyResultCopy, type VerifyResult } from './result'
import { ResendConfirmation } from '../resend-confirmation'
import { SignInForm } from '../sign-up/sign-up-form'

// Opened from the verification email. The token is in the #fragment, so it never reaches a server log.
export default function Verify() {
  const [state, setState] = useState<VerifyResult | 'working' | 'none'>('working')
  const [email, setEmail] = useState('')
  const started = useRef(false)
  useEffect(() => {
    if (started.current) return
    started.current = true
    const token = new URLSearchParams(window.location.hash.slice(1)).get('t') ?? ''
    history.replaceState(null, '', window.location.pathname)
    if (!token) { queueMicrotask(() => setState('none')); return }
    void fetch('/api/auth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) })
      .then(async r => {
        const result = verifyResult(r.status)
        if (result === 'done') {
          const body = await r.json().catch(() => null)
          if (typeof body?.email === 'string') setEmail(body.email)
        }
        setState(result)
      }).catch(() => setState(verifyResult()))
  }, [])
  // The verification link proves ownership only. Continue with normal credentials;
  // the confirmed address is returned by this same-origin exchange, never put in a URL.
  if (state === 'done') return <SignInForm confirmed initialEmail={email} />
  return (
    <main id="main" className="min-h-screen flex items-center justify-center glow px-4 py-10">
      <div className="card p-8 sm:p-10 w-full max-w-sm text-center">
        <h1 className="text-2xl font-medium mb-3">Confirm your email</h1>
        {state === 'working' && <p className="text-dazl-muted text-sm">Confirming...</p>}
        {(state === 'unusable' || state === 'uncertain' || state === 'limited') && (
          <>
            <p className="text-dazl-muted text-sm" role="status">{verifyResultCopy[state]} <a className="underline underline-offset-2" href="/sign-in">Sign in</a> to check whether your email is already confirmed. If it’s still pending, follow the sign-in instructions.</p>
            <ResendConfirmation />
          </>
        )}
        {state === 'none' && (
          <>
            <p className="text-dazl-muted text-sm">Open the link from the email we sent you.</p>
            <ResendConfirmation />
          </>
        )}
      </div>
    </main>
  )
}
