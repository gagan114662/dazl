'use client'
import { useState } from 'react'
import { count, HttpError, nullableText, postJson, record, string, useSnapshot, writeError } from '../request-state'

type State = {
  config: { domain: string; next_run_at: number | null } | null
  keywords: string[]
  results: { keyword: string; indexed: boolean; top_url: string | null; domain: string; checked_at: number }[]
  allowance: { used: number; limit: number }
}

function isResult(v: unknown) {
  return record(v) && string(v.keyword) && typeof v.indexed === 'boolean' && nullableText(v.top_url)
}
function isState(v: unknown): v is State {
  return record(v) && (v.config === null || (record(v.config) && string(v.config.domain) &&
    (v.config.next_run_at === null || count(v.config.next_run_at)))) &&
    Array.isArray(v.keywords) && v.keywords.every(string) && Array.isArray(v.results) &&
    v.results.every(r => isResult(r) && string(r.domain) && count(r.checked_at)) &&
    record(v.allowance) && count(v.allowance.used) && count(v.allowance.limit)
}
type Action = { action: 'domain'; domain: string } | { action: 'add' | 'remove'; keyword: string } | { action: 'run' }
const path = '/api/seo/indexing'

export default function IndexingPanel() {
  const { data: st, error: loadErr, loading, reload: load } = useSnapshot(path, 'indexing checks', isState)
  const [editedDomain, setDomain] = useState<string | null>(null)
  const domain = editedDomain ?? st?.config?.domain ?? ''
  const [kw, setKw] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  async function act(body: Action) {
    if (busy) return
    setBusy(true); setMsg('')
    try {
      await postJson(path, body, (v): v is { ok: true } => record(v) && v.ok === true && !v.error &&
        (body.action !== 'domain' || (string(v.domain) && !!v.domain.trim())) &&
        (body.action !== 'run' || (Array.isArray(v.results) && v.results.length > 0 && v.results.every(isResult))))
      const next = await load()
      // An add returns only {ok:true}. Don't clear input until the saved list confirms this keyword.
      if (body.action === 'add') {
        if (!next?.keywords.includes(body.keyword.replace(/\s+/g, ' '))) {
          setMsg('Could not confirm the keyword on the saved list. Reload the list before trying again.')
          return
        }
        setKw(current => current === kw ? '' : current)
      }
    } catch (e) {
      if (e instanceof HttpError && e.status < 500) { setMsg(writeError(e)); return }
      setMsg(writeError(e) + ' Could not confirm this change. Check the saved list before trying again.')
      await load()
    } finally { setBusy(false) }
  }
  const errLine = loadErr ? <p role="alert" className="text-sm text-red-700 mt-2" data-testid="indexing-load-error">{loadErr} <button disabled={loading} className="underline min-h-11" onClick={() => void load()}>Try again</button></p> : null
  if (!st) return <div className="card p-6 mb-8"><h2 className="font-semibold mb-1">Weekly indexing checks</h2>{errLine || <p role="status" className="text-sm">Loading indexing checks…</p>}</div>
  const resultFor = (k: string) => st.results.find(r => r.keyword === k)
  return (
    <div className="card p-6 mb-8">
      <h2 className="font-semibold mb-1">Weekly indexing checks</h2>
      <p className="text-[#555] text-sm mb-3">Each week dazl checks whether your domain appears for these keywords. Results vary by time and place. If a search misses your site, check the result before making changes.</p>
      <div className="flex gap-2 mb-3">
        <input className="field min-w-0 flex-1" placeholder="yourdomain.com" value={domain} onChange={e => setDomain(e.target.value)} maxLength={253} />
        <button className="btn-primary text-sm" disabled={busy || !domain.trim()} onClick={() => act({ action: 'domain', domain: domain.trim() })}>Save domain</button>
      </div>
      {st.config && (
        <>
          <div className="flex gap-2 mb-3">
            <input className="field min-w-0 flex-1" placeholder="a keyword buyers search, e.g. crm for small teams" value={kw} onChange={e => setKw(e.target.value)} maxLength={120} />
            <button className="btn-primary text-sm" disabled={busy || kw.trim().length < 2 || st.keywords.length >= 10} onClick={() => act({ action: 'add', keyword: kw.trim() })}>Add keyword</button>
          </div>
          {st.keywords.length === 0 && <p className="text-sm mb-3 text-dazl-muted">No keywords added yet.</p>}
          {st.keywords.length > 0 && (
            <ul className="text-sm space-y-1 mb-3">
              {st.keywords.map(k => {
                const r = resultFor(k)
                return (
                  <li key={k} className="flex items-center justify-between gap-3">
                    <span className="break-all">{k}</span>
                    <span className="flex items-center gap-3">
                      {r ? <span className="text-xs" title={`checked ${r.domain} on ${new Date(r.checked_at * 1000).toLocaleString()}`}>{r.indexed ? <span className="text-green-700">listed</span> : <span className="text-red-700">not found</span>} <span className="text-[#999]">· {new Date(r.checked_at * 1000).toLocaleDateString()}</span> <span className="sr-only">(checked {r.domain} on {new Date(r.checked_at * 1000).toLocaleString()})</span></span> : <span className="text-[#999] text-xs">not checked yet</span>}
                      <button className="text-xs underline text-[#888]" disabled={busy} onClick={() => act({ action: 'remove', keyword: k })}>remove</button>
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-4 text-xs text-[#555]">
            <span>{st.keywords.length}/10 keywords · {st.allowance.used}/{st.allowance.limit} weekly searches used</span>
            <button className="underline" disabled={busy || st.keywords.length === 0} onClick={() => act({ action: 'run' })}>Check now</button>
            {st.config.next_run_at && <span>next automatic check {new Date(st.config.next_run_at * 1000).toLocaleDateString()}</span>}
          </div>
        </>
      )}
      {msg && <p role="alert" className="text-sm text-red-700 mt-2" data-testid="indexing-error">{msg}</p>}
      {msg && !loadErr && <button className="text-sm underline min-h-11" disabled={loading || busy} onClick={() => void load()}>Reload saved list</button>}
      {errLine}
    </div>
  )
}
