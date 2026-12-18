'use client'
import { useState } from 'react'
import { count, postJson, record, string, useSnapshot, writeError } from '../request-state'
import { markdownToPlain } from '@/lib/text/plain'

type Brief = { id: string; topic: string; brief: string; created_at: number }

function isBrief(v: unknown): v is Brief {
  return record(v) && string(v.id) && !!v.id && string(v.topic) && string(v.brief) && !!v.brief.trim() && count(v.created_at)
}
const isList = (v: unknown): v is { briefs: Brief[] } => record(v) && Array.isArray(v.briefs) && v.briefs.every(isBrief)
const path = '/api/seo/brief'

export default function BriefPanel() {
  const { data, error: loadErr, loading, reload: load, accept } = useSnapshot(path, 'saved briefs', isList)
  const briefs = data?.briefs ?? []
  const [topic, setTopic] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  async function run() {
    if (busy) return
    setBusy(true); setMsg('')
    try {
      const saved = await postJson(path, { topic }, isBrief)
      accept({ briefs: [saved, ...briefs.filter(b => b.id !== saved.id)].slice(0, 10) })
      setTopic(current => current === topic ? '' : current)
    } catch (e) {
      setMsg(writeError(e) + ' Could not confirm the brief. Check saved briefs before trying again.')
    } finally { setBusy(false) }
  }
  return (
    <div className="card p-6 mb-8">
      <h2 className="font-semibold mb-1">Content brief</h2>
      <p className="text-[#555] text-sm mb-3">A blog-post brief for a topic your buyers search. Review the brief before writing or publishing.</p>
      <div className="flex gap-2 mb-3">
        <input className="field min-w-0 flex-1" placeholder="e.g. how to find b2b leads without cold email" value={topic} onChange={e => setTopic(e.target.value)} maxLength={300} />
        <button className="btn-primary text-sm" disabled={busy || topic.trim().length < 3} onClick={run}>{busy ? 'Drafting...' : 'Draft brief'}</button>
      </div>
      {msg && <p role="alert" className="text-sm text-red-700 mb-2" data-testid="brief-error">{msg} {!loadErr && <button className="underline min-h-11" disabled={loading} onClick={() => void load()}>Reload saved briefs</button>}</p>}
      {loadErr && <p role="alert" className="text-sm text-red-700 mb-2" data-testid="brief-load-error">{loadErr} <button className="underline" onClick={() => void load()}>Reload saved briefs</button></p>}
      {loading && <p role="status" className="text-sm">Loading saved briefs…</p>}
      {data && !briefs.length && !loading && !loadErr && <p className="text-sm text-dazl-muted">No saved briefs yet.</p>}
      {briefs.map(b => (
        <details key={b.id} className="text-sm mb-2">
          <summary className="cursor-pointer font-medium">{b.topic} <span className="text-[#999] text-xs">{new Date(b.created_at * 1000).toLocaleDateString()}</span></summary>
          <pre className="whitespace-pre-wrap break-words text-[#333] text-xs mt-2 font-sans">{markdownToPlain(b.brief)}</pre>
        </details>
      ))}
    </div>
  )
}
