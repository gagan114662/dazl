'use client'
import { useState } from 'react'
import { knownErrorCopy } from '@/lib/error-copy'

// The search box for a place where the home page site is not in front of this app (staging, previews, a local run:
// lib/search-entry.ts homeFormPresent). Production never renders it: there the home page's form is the only one. What
// you sell and one sentence, sent to the same POST /api/scan as the home page sends them (offer and query: a search
// with no offer is refused for an account that has none saved), then the search's own page.
export default function AppSearchStart() {
  const [offer, setOffer] = useState('')
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function start(e: React.FormEvent) {
    e.preventDefault(); setError(''); setBusy(true)
    try {
      const r = await fetch('/api/scan', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offer: offer.trim(), query: query.trim() }) })
      const j = await r.json().catch(() => ({}))
      if (r.ok && typeof j.job_id === 'string' && /^[0-9a-f]{24}$/.test(j.job_id)) { window.location.assign(`/app/leads?job_id=${j.job_id}`); return }
      setError(knownErrorCopy(j.error) ?? (typeof j.error === 'string' && j.error.includes(' ') ? j.error : 'The search did not start. Try again.'))
    } catch { setError('Could not reach the server. Check your connection and try again.') } finally { setBusy(false) }
  }
  return (
    <form id="new-search" onSubmit={e => void start(e)} className="w-full" data-testid="app-search-start">
      <p className="text-sm font-semibold mb-2">New search</p>
      <label htmlFor="app-search-offer" className="block text-sm mb-1">What you sell</label>
      <input id="app-search-offer" className="field w-full mb-3" required minLength={3} maxLength={200} value={offer} onChange={e => setOffer(e.target.value)} placeholder="Booking software for clinics" />
      <label htmlFor="app-search-query" className="block text-sm mb-1">Who you want to reach</label>
      <div className="flex flex-wrap gap-2">
        <textarea id="app-search-query" className="field flex-1 min-w-0" rows={2} required minLength={3} maxLength={600} value={query} onChange={e => setQuery(e.target.value)} placeholder="Who buys what you sell, and the sign they need it" />
        <button className="btn-primary btn-sm self-start" disabled={busy}>{busy ? 'Starting...' : 'Start search'}</button>
      </div>
      {error && <p role="alert" className="text-sm mt-2">{error}</p>}
    </form>
  )
}
