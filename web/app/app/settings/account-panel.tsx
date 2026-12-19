'use client'
import { useEffect, useState } from 'react'
import { takeGoogleLinkResult } from '../trial-refusal-notice'
import { linkGoogleHref } from '@/lib/google-link'

type Status = { email: string; verified: boolean; google: boolean }
const fetchStatus = (): Promise<Status | null> => fetch('/api/auth/email').then(r => r.ok ? r.json() : null).catch(() => null)
const browserZone = (): string => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || '' } catch { return '' } }
const postProfile = (body: unknown): Promise<{ timezone?: string | null } | null> =>
  fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.ok ? r.json() : null).catch(() => null)

// The account's email, whether it is confirmed, changing it, and adding Google sign-in. Joining a team workspace
// needs a confirmed email.
export default function AccountPanel() {
  const [s, setS] = useState<Status | null>(null)
  const [msg, setMsg] = useState('')
  const [next, setNext] = useState('')
  // #2054 follow-up: the account's time zone (its day for send caps and reset times). Loaded on its own fetch, so a
  // profile failure hides only this control, never the panel. undefined = not loaded or failed.
  const [zone, setZone] = useState<string | null | undefined>(undefined)
  const [tzInput, setTzInput] = useState('')
  useEffect(() => {
    void fetchStatus().then(setS)
    // #1319: the link result arrives in a short-lived cookie (or an old ?google= address), read once
    const g = takeGoogleLinkResult()
    if (g) queueMicrotask(() => setMsg(g.text))
  }, [])
  useEffect(() => {
    let live = true
    void fetch('/api/settings/profile').then(r => r.ok ? r.json() : null).catch(() => null).then((p: { timezone?: string | null } | null) => {
      if (!live || !p) return
      setZone(p.timezone ?? null)
      // No saved zone - a Google or native-form sign-up, or an older account: prefill this browser's zone as an
      // unsaved field value, so the account's day is one Save away. Nothing is written on load; the panel's Save
      // persists it through the profile route like any other edit.
      setTzInput(p.timezone ?? browserZone())
    })
    return () => { live = false }
  }, [])
  async function saveZone() {
    const j = await postProfile({ timezone: tzInput.trim() })
    if (j) { setZone(j.timezone ?? null); setTzInput(j.timezone ?? ''); setMsg('Time zone saved.') }
    else setMsg('That time zone was not saved. Check the spelling, like America/Toronto.')
  }
  async function post(path: string, body: unknown, done: (j: { sent?: boolean; message?: string }) => string) {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const j = await r.json().catch(() => ({}))
    setMsg(r.ok ? done(j) : j.error === 'reauth_required' ? 'Confirm it is you first (top of this page).' : j.error || 'Something went wrong')
  }
  if (!s) return null
  return (
    <div className="card p-6 mb-4">
      <h3 className="font-semibold mb-1">Sign-in details</h3>
      <p className="text-sm text-[var(--ink-2)]">{s.email} · {s.verified ? 'confirmed' : 'not confirmed yet'}{s.google ? ' · Google sign-in' : ''}</p>
      <div className="flex flex-wrap gap-3 mt-3 text-sm">
        {!s.verified && <button className="btn-primary" onClick={() => void post('/api/auth/email/send-verification', {}, j => j.sent ? `We sent a link to ${s.email}. It works for up to 24 hours.` : 'Check your inbox and spam folder for your latest confirmation link. If it hasn’t arrived, try again later.')}>Send confirmation link</button>}
        {/* #1095: an unconfirmed account can link too (the link confirms the address) */}
        {!s.google && <a className="underline underline-offset-2 inline-flex items-center min-h-[44px]" href={linkGoogleHref('/app/settings')}>Add Google sign-in</a>}
      </div>
      <label className="block mt-4 text-sm font-medium" htmlFor="account-new-email">New email address</label>
      <div className="flex flex-wrap gap-2 mt-1 text-sm">
        <input className="field max-sm:basis-full sm:flex-1 sm:min-w-[12rem]" type="email" placeholder="New email address" id="account-new-email" value={next} onChange={e => setNext(e.target.value)} />
        <button className="btn-primary max-sm:w-full" disabled={!next.trim()} onClick={() => void post('/api/auth/email', { email: next }, j => { setNext(''); return j.message ?? 'Check the new address for a link.' })}>Change email</button>
      </div>
      {zone !== undefined && (
        <div className="mt-4 text-sm">
          <label className="block font-medium mb-1" htmlFor="account-timezone">Time zone</label>
          <div className="flex flex-wrap gap-2 items-center">
            <input id="account-timezone" className="field max-sm:basis-full sm:flex-1 sm:min-w-[12rem]" type="text" placeholder="America/Toronto" value={tzInput} onChange={e => setTzInput(e.target.value)} />
            <button className="btn-primary max-sm:w-full" disabled={!tzInput.trim()} onClick={() => void saveZone()}>Save time zone</button>
          </div>
          <p className="text-xs text-[var(--ink-2)] mt-1">Daily sending and trial limits reset at midnight in your saved time zone.{!zone && ' Until you save a time zone, dazl uses UTC.'}</p>
        </div>
      )}
      {msg && <p role="status" className="text-sm text-[var(--ink-2)] mt-2">{msg}</p>}
    </div>
  )
}
