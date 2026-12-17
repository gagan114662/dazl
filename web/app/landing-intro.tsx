'use client'

import { useState } from 'react'
import { saveIntroduction } from '../lib/landing-intro'
import { sellerInput, WELCOME_SKIPPED_KEY } from '../lib/welcome'

export default function LandingIntro() {
  const [error, setError] = useState('')
  function proceed(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = (event.currentTarget.elements.namedItem('seller-intro') as HTMLTextAreaElement).value
    const seller = sellerInput(text)
    if ('error' in seller) { setError(seller.error); return }
    try {
      if (saveIntroduction(sessionStorage, text)) {
        sessionStorage.removeItem(WELCOME_SKIPPED_KEY)
        // Only the form action navigates. The unnamed field stays out of the request.
        event.currentTarget.submit()
        return
      }
    } catch { /* storage may be disabled */ }
    setError('This browser can’t keep your introduction. Use Start free and enter it after sign-in.')
  }
  return (
    <form className="front-prompt" onSubmit={proceed} aria-label="Find buyers" action="/api/auth/google">
      <textarea id="seller-intro" rows={2} required aria-label="Website or business description"
        aria-describedby="intro-hint" autoComplete="off" onChange={() => setError('')}
        placeholder="Enter your website or tell us what you sell"
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          }
        }} />
      {error && <p role="alert">{error}</p>}
      <div>
        <span id="intro-hint">Continue with Google to review your suggested buyers.</span>
        <button type="submit" aria-label="Continue with Google">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="M12 21V3M4 11l8-8 8 8"/></svg>
        </button>
      </div>
    </form>
  )
}
