'use client'
import { useEffect, useState } from 'react'
import { OFFER_LINE_MAX } from '@/lib/offer-line'

// What you sell: the one line every search is built from. It is asked at sign-up and edited here (owner decision
// 2026-12-12: not on Home). Saved to the business profile and read back before it is called saved. Below it, the seller's own
// list of who not to approach (owner decision 2026-12-13): its own field with a plain count, so the offer line stays short.
export default function SellsPanel() {
  const [sells, setSells] = useState('')
  const [skip, setSkip] = useState('')
  const [profile, setProfile] = useState<'loading' | 'failed' | 'ready'>('loading')
  const ready = profile === 'ready'
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    if (profile !== 'loading') return
    let live = true
    // Both fields are saved together. A partial response must never turn an
    // existing exclusion list into an empty one on the next save.
    void fetch('/api/settings/profile', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(p => {
      if (!live) return
      if (typeof p?.sells !== 'string' || typeof p?.skip_kinds !== 'string') {
        setProfile('failed')
        return
      }
      setSells(p.sells)
      setSkip(p.skip_kinds)
      setProfile('ready')
    }).catch(() => { if (live) setProfile('failed') })
    return () => { live = false }
  }, [profile])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    const value = sells.trim(), avoid = skip.replace(/\s+/g, ' ').trim()
    if (busy || !ready) return
    if (value.length < 3) { setMsg('Describe what you sell in a few words.'); return }
    if (value.length > OFFER_LINE_MAX) { setMsg(`What you sell is ${value.length} characters. Shorten it to ${OFFER_LINE_MAX} or fewer.`); return }
    if (avoid.length > 600) { setMsg('Keep the list of who not to approach under 600 characters.'); return }
    setBusy(true); setMsg('')
    try {
      const r = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sells: value, skip_kinds: avoid }) })
      if (!r.ok) { setMsg(r.status === 403 ? 'You need permission to edit this business profile.' : 'Could not save what you sell. Try again.'); return }
      const back = await fetch('/api/settings/profile', { cache: 'no-store' }).then(x => x.ok ? x.json() : null).catch(() => null)
      if (back?.sells !== value || back?.skip_kinds !== avoid) { setMsg('Could not confirm it was saved. Refresh and try again.'); return }
      window.dispatchEvent(new Event('profile-updated'))
      setMsg('Saved.')
    } catch { setMsg('Could not reach the server. Check your connection and try again.') } finally { setBusy(false) }
  }
  return (
    <form className="card p-6 mb-4" onSubmit={e => void save(e)} data-testid="sells-panel">
      <div>
        <label htmlFor="settings-sells" className="block font-semibold mb-1">What you sell</label>
        <p id="settings-sells-help" className="text-sm text-[var(--ink-2)] mb-2">Every search looks for businesses that need this.</p>
        <input id="settings-sells" aria-describedby="settings-sells-help settings-sells-count" className="field w-full" required minLength={3} disabled={busy || !ready} value={sells} onChange={e => { setSells(e.target.value); setMsg('') }} placeholder="Booking software for clinics" />
        <p className="text-xs text-right text-[var(--ink-2)] mt-1" id="settings-sells-count" data-testid="settings-sells-count">{sells.trim().length} / {OFFER_LINE_MAX}</p>
      </div>
      <div className="mt-5">
        <label htmlFor="settings-skip" className="block font-semibold mb-1">Don&apos;t approach</label>
        <p id="settings-skip-help" className="text-sm text-[var(--ink-2)] mb-2">List the kinds of businesses to exclude from every search. Separate them with commas.</p>
        <textarea id="settings-skip" aria-describedby="settings-skip-help settings-skip-count" className="field w-full" rows={2} maxLength={600} disabled={busy || !ready} value={skip} onChange={e => { setSkip(e.target.value); setMsg('') }} placeholder="Restaurants, caterers" data-testid="settings-skip" />
        <p className="text-xs text-right text-[var(--ink-2)] mt-1" id="settings-skip-count" data-testid="settings-skip-count">{skip.length} / 600</p>
      </div>
      <div className="flex flex-wrap items-center gap-3 mt-3">
        {profile === 'failed' ? <>
          <span className="text-sm" role="alert">We couldn’t load your offer and exclusions. Your saved details are unchanged.</span>
          <button type="button" className="btn-ghost min-h-11" onClick={() => setProfile('loading')}>Try again</button>
        </> : <button type="submit" className="btn-ghost" disabled={busy || !ready}>{busy ? 'Saving...' : ready ? 'Save' : 'Loading…'}</button>}
        {msg && <span className="text-sm" role="status">{msg}</span>}
      </div>
    </form>
  )
}
