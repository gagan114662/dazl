'use client'
import { useState } from 'react'
import { acknowledged, count, nullableText, postJson, record, string, useSnapshot, writeError } from '../request-state'
import { markdownToPlain } from '@/lib/text/plain'

type Nj = { id: string; url: string; title: string | null; draft: string; status: string; created_at: number }

function isItem(v: unknown): v is Nj {
  return record(v) && string(v.id) && !!v.id && string(v.url) && /^https:\/\//i.test(v.url) && nullableText(v.title) &&
    string(v.draft) && !!v.draft.trim() && (v.status === 'draft' || v.status === 'approved') && count(v.created_at)
}
const isList = (v: unknown): v is { newsjacks: Nj[] } => record(v) && Array.isArray(v.newsjacks) && v.newsjacks.every(isItem)
const path = '/api/seo/newsjack'

export default function NewsjackPanel() {
  const { data, error: loadErr, loading, reload: load, accept } = useSnapshot(path, 'drafts', isList)
  const items = data?.newsjacks ?? []
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState('')
  const [copied, setCopied] = useState('')
  async function create() {
    if (busy) return
    setBusy('create'); setMsg('')
    try {
      const saved = await postJson(path, { url }, (v): v is Nj => isItem(v) && v.status === 'draft')
      accept({ newsjacks: [saved, ...items.filter(n => n.id !== saved.id)].slice(0, 10) })
      setUrl(current => current === url ? '' : current)
    } catch (e) {
      setMsg(writeError(e) + ' Could not confirm a new draft. Your link is kept. Check the list before trying again.')
      await load()
    } finally { setBusy('') }
  }
  async function approve(id: string) {
    if (busy) return
    setBusy(id); setMsg('')
    try {
      await postJson(path, { action: 'approve', id }, acknowledged)
      accept({ newsjacks: items.map(n => n.id === id ? { ...n, status: 'approved' } : n) })
    } catch (e) {
      setMsg(writeError(e) + ' Could not confirm approval. Check the list before trying again.')
      await load()
    } finally { setBusy('') }
  }
  async function copy(id: string, text: string) {
    setCopied(''); setMsg('')
    try { await navigator.clipboard.writeText(text); setCopied(id); setTimeout(() => setCopied(''), 2000) } catch { setMsg('Copy failed - select the text and copy it by hand.') }
  }
  return (
    <div className="card p-6 mb-8">
      <h2 className="font-semibold mb-1">Newsjacking drafts</h2>
      <p className="text-[#555] text-sm mb-3">Paste a news link, get a draft take to review. dazl never posts anything - approve the draft, copy it, and publish it yourself in your own Notion or channels.</p>
      <div className="flex gap-2 mb-3">
        <input className="field min-w-0 flex-1" type="url" placeholder="https://news-site.example/big-story" value={url} onChange={e => setUrl(e.target.value)} maxLength={480} />
        <button className="btn-primary text-sm" disabled={!!busy || !url.trim().startsWith('https://')} onClick={create}>{busy === 'create' ? 'Reading + drafting...' : 'Draft take'}</button>
      </div>
      {msg && <p role="alert" className="text-sm text-red-700 mb-2" data-testid="newsjack-error">{msg}</p>}
      {loadErr && <p role="alert" className="text-sm text-red-700 mb-2" data-testid="newsjack-load-error">{loadErr} <button className="underline" onClick={() => void load()}>Try again</button></p>}
      {loading && <p role="status" className="text-sm">Loading drafts…</p>}
      {data && !items.length && !loading && !loadErr && <p className="text-sm text-dazl-muted">No drafts yet.</p>}
      {items.map(n => (
        <details key={n.id} className="text-sm mb-2" open={n.status === 'draft'}>
          <summary className="cursor-pointer font-medium">
            {n.title || n.url} {n.status === 'approved' ? <span className="text-green-700 text-xs ml-1">approved</span> : <span className="text-[#999] text-xs ml-1">draft</span>}
            <span className="text-[#999] text-xs ml-2">{new Date(n.created_at * 1000).toLocaleDateString()}</span>
          </summary>
          <pre className="whitespace-pre-wrap break-words text-[#333] text-xs mt-2 font-sans">{markdownToPlain(n.draft)}</pre>
          <div className="flex gap-4 mt-2 text-xs">
            {n.status === 'draft' && <button className="underline" disabled={!!busy} onClick={() => approve(n.id)}>Approve</button>}
            {n.status === 'approved' && <button className="underline" onClick={() => copy(n.id, n.draft)}>{copied === n.id ? 'Copied' : 'Copy to clipboard'}</button>}
            <a className="underline text-[#888]" href={n.url} target="_blank" rel="noopener noreferrer">Source</a>
          </div>
        </details>
      ))}
    </div>
  )
}
