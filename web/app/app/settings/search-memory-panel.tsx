'use client'
import { useEffect, useState } from 'react'
import { rejectionWords } from '@/lib/scan/rejected-left-out'

// #2591 row 2: what dazl remembers for the next search (lib/hermes/memory.ts), each item with Forget. Rendered only while
// DAZL_HERMES_MEMORY is on (app/app/settings/page.tsx).
interface Rejection { id: string; company: string; level: 'account' | 'person' | 'event'; reason: string; person: string | null; event_date: string | null }
interface Reply { key: string; company: string; reply: 'interested' | 'declined' | 'opted_out' | 'replied' }
interface Remembered { sells: string; rejected: Rejection[]; replied: Reply[] }

const REPLY_WORDS: Record<Reply['reply'], string> = { interested: 'replied with interest', declined: 'said no', opted_out: 'asked not to be contacted', replied: 'replied' }
function rejectionLine(r: Rejection): string {
  const why = rejectionWords(r.reason)
  if (r.level === 'person') return `${r.person ?? 'a person'} at ${r.company}${why ? `: ${why}` : ''}`
  if (r.level === 'event') return `${r.company}${r.event_date ? `, the event of ${r.event_date}` : ''}${why ? `: ${why}` : ''}`
  return `${r.company}${why ? `: ${why}` : ''}`
}

export default function SearchMemoryPanel() {
  const [m, setM] = useState<Remembered | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    void fetch('/api/settings/search-memory', { cache: 'no-store' }).then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status)))).then(j => {
      if (!j || typeof j.sells !== 'string' || !Array.isArray(j.rejected) || !Array.isArray(j.replied)) throw new Error('shape')
      setM(j)
    }).catch(() => setFailed(true))
  }, [])

  async function forget(item: { kind: 'rejection'; id: string } | { kind: 'reply'; key: string }, label: string) {
    setBusy(label); setMsg('')
    const r = await fetch('/api/settings/search-memory', { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(item) }).catch(() => null)
    setBusy(null)
    if (!r?.ok) { setMsg(`Could not forget ${label}. Refresh and try again.`); return }
    setM(cur => cur && (item.kind === 'rejection'
      ? { ...cur, rejected: cur.rejected.filter(x => x.id !== item.id) }
      : { ...cur, replied: cur.replied.filter(x => x.key !== item.key) }))
    setMsg(`Forgot ${label}. Your next search can find it again.`)
  }

  if (failed) return <div className="card p-6 mb-4"><h2 className="font-semibold mb-1">What your next search remembers</h2><p className="text-sm" role="alert" data-testid="search-memory-unread">Could not load what dazl remembers. Refresh to retry.</p></div>
  if (!m) return null
  const button = (label: string, onClick: () => void) => (
    <button type="button" className="text-sm underline underline-offset-4 min-h-11 px-2 shrink-0" disabled={busy !== null} onClick={onClick} aria-label={`Forget ${label}`}>{busy === label ? 'Forgetting...' : 'Forget'}</button>
  )
  return (
    <div className="card p-6 mb-4" data-testid="search-memory">
      <h2 className="font-semibold mb-1">What your next search remembers</h2>
      <p className="text-[#555] text-sm mb-4">dazl tells your next search what you sell and asks it to leave out the companies below. Companies that replied with interest are also examples of buyers to find more like. Forget an item and your next search no longer uses it.</p>
      <h3 className="text-xs text-gray-500 mb-1">What you sell</h3>
      <p className="text-sm mb-4">{m.sells || 'Nothing saved yet.'} <a className="underline underline-offset-4 inline-flex items-center min-h-11" href="#account">Change it under Account</a></p>
      <h3 className="text-xs text-gray-500 mb-1">Companies and people you rejected</h3>
      {m.rejected.length ? <ul className="mb-4">{m.rejected.map(r => { const line = rejectionLine(r); return (
        <li key={r.id} className="flex items-center justify-between gap-2 text-sm border-b border-[#eee]"><span>{line}</span>{button(line, () => void forget({ kind: 'rejection', id: r.id }, line))}</li>) })}</ul>
        : <p className="text-sm mb-4">None.</p>}
      <h3 className="text-xs text-gray-500 mb-1">Companies that replied to your emails</h3>
      {m.replied.length ? <ul className="mb-2">{m.replied.map(r => { const line = `${r.company}: ${REPLY_WORDS[r.reply]}`; return (
        <li key={r.key} className="flex items-center justify-between gap-2 text-sm border-b border-[#eee]"><span>{line}</span>{button(line, () => void forget({ kind: 'reply', key: r.key }, line))}</li>) })}</ul>
        : <p className="text-sm mb-2">None yet.</p>}
      {msg && <p className="text-sm text-[#555] mt-3" role="status">{msg}</p>}
    </div>
  )
}
