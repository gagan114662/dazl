'use client'
import { useEffect, useState } from 'react'

// What you sell: the one line every search is built from. It is asked at sign-up and edited here (owner decision
// 2026-12-12: not on Home). Saved to the business profile and read back before it is called saved. Below it, the seller's own
// list of who not to approach (owner decision 2026-12-13): its own field with a plain count, so the offer line stays short.
export default function SellsPanel() {
  const [sells, setSells] = useState('')
  const [skip, setSkip] = useState('')
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    let live = true
    void fetch('/api/settings/profile', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(p => { if (live && typeof p?.sells === 'string') setSells(p.sells); if (live && typeof p?.skip_kinds === 'string') setSkip(p.skip_kinds) }).catch(() => {}).finally(() => { if (live) setReady(true) })
    return () => { live = false }
  }, [])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    const value = sells.trim(), avoid = skip.replace(/\s+/g, ' ').trim()
    if (busy || !ready) return
    if (value.length < 3 || value.length > 150) { setMsg('Describe what you sell in 3 to 150 characters.'); return }
    if (avoid.length > 600) { setMsg('Keep the list of who not to approach under 600 characters.'); return }
    setBusy(true); setMsg('')
    try {
      const r = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sells: value, skip_kinds: avoid }) })
      if (!r.ok) { setMsg(r.status === 403 ? 'You need permission to edit this business profile.' : 'Could not save what you sell. Try again.'); return }
      const back = await fetch('/api/settings/profile', { cache: 'no-store' }).then(x => x.ok ? x.json() : null).catch(() => null)
      if (back?.sells !== value || (back?.skip_kinds ?? '') !== avoid) { setMsg('Could not confirm it was saved. Refresh and try again.'); return }
      window.dispatchEvent(new Event('profile-updated'))
      setMsg('Saved.')
    } catch { setMsg('Could not reach the server. Check your connection and try again.') } finally { setBusy(false) }
  }
  return (
    <form className="card p-6 mb-4" onSubmit={e => void save(e)} data-testid="sells-panel">
      {/* Two rows, each a label with its help on the left and its field on the right (app-linear.css .sells-row). */}
      <div className="sells-row">
        <div>
          <label htmlFor="settings-sells" className="block font-semibold mb-1">What you sell</label>
          <p className="text-sm text-[var(--ink-2)] mb-3">Every search looks for businesses that need this.</p>
        </div>
        <input id="settings-sells" className="field w-full" required minLength={3} maxLength={150} disabled={busy || !ready} value={sells} onChange={e => { setSells(e.target.value); setMsg('') }} placeholder="What you sell, in one line" />
      </div>
      <div className="sells-row mt-5">
        <div>
          <label htmlFor="settings-skip" className="block font-semibold mb-1">Don&apos;t approach</label>
          <p className="text-sm text-[var(--ink-2)] mb-3">Kinds of business that are not your buyers, separated by commas. Every search leaves them out.</p>
        </div>
        <div>
          <textarea id="settings-skip" className="field w-full" rows={2} maxLength={600} disabled={busy || !ready} value={skip} onChange={e => { setSkip(e.target.value); setMsg('') }} placeholder="Kinds of business to leave out, separated by commas" data-testid="settings-skip" />
          <p className="text-xs text-[var(--ink-2)] mt-1" data-testid="settings-skip-count">{skip.length} / 600</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3 mt-3">
        <button className="btn-ghost" disabled={busy || !ready}>{busy ? 'Saving...' : 'Save'}</button>
        {msg && <span className="text-sm" role="status">{msg}</span>}
      </div>
    </form>
  )
}
