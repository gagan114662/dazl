'use client'
import { useEffect, useState } from 'react'
import { count, HttpError, postJson, record, string, UnexpectedResponse, useSnapshot, writeError } from '../request-state'
import IndexingPanel from './indexing-panel'
import NewsjackPanel from './newsjack-panel'

import DirectoriesPanel from './directories-panel'
import BriefPanel from './brief-panel'

interface Check { id: string; label: string; ok: boolean; value: string; hint: string }
interface Audit { id: string; domain: string; results: { domain: string; fetched_at: number; checks: Check[] }; created_at: number }

function isAudit(v: unknown): v is Audit['results'] {
  return record(v) && string(v.domain) && !!v.domain.trim() && count(v.fetched_at) && Array.isArray(v.checks) &&
    v.checks.every((c: unknown) => record(c) && string(c.id) && string(c.label) && typeof c.ok === 'boolean' && string(c.value) && string(c.hint))
}
function isList(v: unknown): v is { audits: Audit[] } {
  return record(v) && Array.isArray(v.audits) && v.audits.every((a: unknown) => record(a) &&
    string(a.id) && string(a.domain) && count(a.created_at) && isAudit(a.results))
}
const path = '/api/seo/audit'

export default function SeoClient() {
  const [editedDomain, setDomain] = useState<string | null>(null)
  const [website, setWebsite] = useState('')
  const domain = editedDomain ?? website
  const { data, loading, error: loadErr, reload: loadAudits, accept } = useSnapshot(path, 'past audits', isList)
  const audits = data?.audits ?? []
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    // A slow prefill must never replace a value the user already edited, including an empty one.
    const ctl = new AbortController()
    void fetch('/api/settings/profile', { signal: ctl.signal }).then(r => r.ok ? r.json() : null).then(j => {
      if (!ctl.signal.aborted && string(j?.website)) setWebsite(j.website.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, ''))
    }).catch(() => { /* optional prefill */ })
    return () => ctl.abort()
  }, [])
  async function run(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    setBusy(true); setMsg('')
    try {
      const result = await postJson(path, { domain }, isAudit)
      accept({ audits: [{ id: 'new-' + Date.now(), domain: result.domain, results: result, created_at: result.fetched_at }, ...audits].slice(0, 10) })
    } catch (e) {
      if (e instanceof HttpError && e.status < 500) { setMsg(writeError(e)); return }
      setMsg((e instanceof UnexpectedResponse ? 'The response could not be read.' : writeError(e)) +
        ' It is not known whether the audit finished. Check past audits before trying again.')
      await loadAudits()
    } finally { setBusy(false) }
  }
  const input = 'min-w-0 bg-white border border-black/20 rounded px-4 py-2.5 text-[#111] text-sm'
  return (
    <div className="p-4 sm:p-8 max-w-3xl [overflow-wrap:anywhere]">
      <h1 className="text-2xl font-bold tracking-tight mb-1">SEO</h1>
      <p className="text-[#555] text-sm mb-6">Indexing audit: the basics a search engine needs to find and list your site. The page is fetched directly - nothing is sent to a third party.</p>
      <form onSubmit={run} className="flex gap-2 mb-8">
        <input className={`${input} flex-1`} placeholder="yourdomain.com" value={domain} onChange={e => setDomain(e.target.value)} maxLength={253} />
        <button className="btn-primary px-5 py-2 text-sm" disabled={busy || !domain.trim()}>{busy ? 'Auditing...' : 'Run audit'}</button>
      </form>
      {msg && <p role="alert" className="text-sm text-red-700 mb-4" data-testid="audit-error">{msg}</p>}
      {loadErr && <p role="alert" className="text-sm text-red-700 mb-4" data-testid="audit-load-error">{loadErr} <button className="underline" onClick={() => void loadAudits()}>Try again</button></p>}

      <BriefPanel />
      <NewsjackPanel />
      <IndexingPanel />
      <DirectoriesPanel />
      {loading && <p role="status" className="text-sm">Loading past audits…</p>}
      {data && !audits.length && !loading && !loadErr && <p className="text-sm text-dazl-muted">No past audits yet.</p>}
      {audits.map(a => (
        <div key={a.id} className="card p-6 mb-4">
          <div className="flex items-center justify-between mb-3">
            <span className="font-medium text-sm">{a.results.domain}</span>
            <span className="text-xs text-[#888]">{new Date(a.created_at * 1000).toLocaleString()}</span>
          </div>
          <ul className="space-y-2">
            {a.results.checks.map(c => (
              <li key={c.id} className="text-sm">
                <span className={c.ok ? 'text-green-700' : 'text-red-700'}>{c.ok ? '✓' : '✗'}</span>{' '}
                <span className="font-medium">{c.label}</span>{' '}
                <span className="text-[#555]">{c.value}</span>
                {!c.ok && c.hint && <span className="block text-xs text-[#888] mt-0.5 ml-5">{c.hint}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  )
}
