'use client'
import { useEffect, useState } from 'react'

// What you sell: the one line every search is built from. It is asked at sign-up and edited here (owner decision
// 2026-12-12: not on Home). Saved to the business profile and read back before it is called saved.
export default function SellsPanel() {
  const [sells, setSells] = useState('')
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    let live = true
    void fetch('/api/settings/profile', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).then(p => { if (live && typeof p?.sells === 'string') setSells(p.sells) }).catch(() => {}).finally(() => { if (live) setReady(true) })
    return () => { live = false }
  }, [])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    const value = sells.trim()
    if (busy || !ready) return
    if (value.length < 3 || value.length > 150) { setMsg('Describe what you sell in 3 to 150 characters.'); return }
    setBusy(true); setMsg('')
    try {
      const r = await fetch('/api/settings/profile', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sells: value }) })
      if (!r.ok) { setMsg(r.status === 403 ? 'You need permission to edit this business profile.' : 'Could not save what you sell. Try again.'); return }
      const back = await fetch('/api/settings/profile', { cache: 'no-store' }).then(x => x.ok ? x.json() : null).catch(() => null)
      if (back?.sells !== value) { setMsg('Could not confirm it was saved. Refresh and try again.'); return }
      window.dispatchEvent(new Event('profile-updated'))
      setMsg('Saved.')
    } catch { setMsg('Could not reach the server. Check your connection and try again.') } finally { setBusy(false) }
  }
  return (
    <form className="card p-6 mb-4" onSubmit={e => void save(e)} data-testid="sells-panel">
      <label htmlFor="settings-sells" className="block font-semibold mb-1">What you sell</label>
      <p className="text-sm text-[var(--ink-2)] mb-3">Every search looks for businesses that need this.</p>
      <input id="settings-sells" className="field w-full" required minLength={3} maxLength={150} disabled={busy || !ready} value={sells} onChange={e => { setSells(e.target.value); setMsg('') }} placeholder="Booking software for clinics" />
      <div className="flex flex-wrap items-center gap-3 mt-3">
        <button className="btn-ghost" disabled={busy || !ready}>{busy ? 'Saving...' : 'Save'}</button>
        {msg && <span className="text-sm" role="status">{msg}</span>}
      </div>
    </form>
  )
}
