'use client'
import { useState } from 'react'
import { acknowledged, count, nullableText, postJson, record, string, useSnapshot, writeError } from '../request-state'
import { platformStatusText } from '@/lib/plain-codes'
import ThreadMetrics from './thread-metrics'
import { Pill } from '../ui/bits'

const STATUS = { draft: 'Draft ready', edited: 'Edited', copied: 'Copied', posted: 'Posted by you' } as const

type Thread = {
  id: string; platform: 'reddit' | 'x'; url: string; title: string; quote: string; query: string
  date: string | null; buyer_intent?: string | null
  draft: string | null; draft_status: 'draft' | 'edited' | 'copied' | 'posted' | null
}
type State = { queries: string[]; threads: Thread[]; platforms: { reddit: boolean; x: boolean }; consent: boolean; has_key: boolean }

function isThread(v: unknown): v is Thread {
  return record(v) && string(v.id) && !!v.id && (v.platform === 'reddit' || v.platform === 'x') &&
    string(v.url) && /^https?:\/\//i.test(v.url) && string(v.title) && string(v.quote) && string(v.query) &&
    nullableText(v.date) && nullableText(v.draft) && nullableText(v.buyer_intent ?? null) &&
    (v.draft_status === null || (string(v.draft_status) && Object.hasOwn(STATUS, v.draft_status)))
}
function isState(v: unknown): v is State {
  return record(v) && Array.isArray(v.queries) && v.queries.every(string) &&
    Array.isArray(v.threads) && v.threads.every(isThread) && record(v.platforms) &&
    typeof v.platforms.reddit === 'boolean' && typeof v.platforms.x === 'boolean' &&
    typeof v.consent === 'boolean' && typeof v.has_key === 'boolean'
}
type Refresh = { added: number; filtered: number; graded: number; ungraded_remaining: number; platforms: Record<string, string> }
function isRefresh(v: unknown): v is Refresh {
  return record(v) && count(v.added) && count(v.filtered) && count(v.graded) && count(v.ungraded_remaining) &&
    record(v.platforms) && Object.entries(v.platforms).every(([p, status]) => (p === 'reddit' || p === 'x') && string(status))
}

const without = (o: Record<string, string>, k: string) => { const c = { ...o }; delete c[k]; return c }

export default function SocialClient() {
  const { data: state, error: loadErr, reload: load, accept } = useSnapshot('/api/replies', 'social threads', isState)
  const [newQuery, setNewQuery] = useState('')
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState('')
  const [copied, setCopied] = useState('')
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<string | null>(null)
  const [cardErr, setCardErr] = useState<Record<string, string>>({})

  async function saveQueries(queries: string[], added?: string) {
    if (!state || busy) return
    setBusy('queries'); setMsg('')
    const expected = [...new Set(queries.map(q => q.trim().replace(/\s+/g, ' ')))]
    try {
      const receipt = await postJson('/api/replies', { action: 'set_queries', queries },
        (v): v is { ok: true; queries: string[] } => record(v) && v.ok === true && !v.error &&
          Array.isArray(v.queries) && v.queries.length === expected.length && v.queries.every((q, i) => q === expected[i]))
      accept({ ...state, queries: receipt.queries })
      if (added !== undefined) setNewQuery(current => current === added ? '' : current)
    } catch (e) {
      setMsg(writeError(e) + ' Search changes are unconfirmed. Check the list before trying again.')
      await load()
    } finally { setBusy('') }
  }
  async function refresh() {
    if (busy) return
    setBusy('refresh'); setMsg('')
    try {
      const j = await postJson('/api/replies', { action: 'refresh' }, isRefresh)
      const parts = Object.entries(j.platforms).map(([p, s]) => `${p === 'x' ? 'X' : 'Reddit'}: ${platformStatusText(s)}`)
      const kept = `${j.added} new thread${j.added === 1 ? '' : 's'} found`
      const dropped = j.filtered > 0 ? `, ${j.filtered} off-topic result${j.filtered === 1 ? '' : 's'} filtered out` : ''
      const gradedPart = j.graded > 0 ? ` Matches graded for buyer intent: ${j.graded}.` : ''
      const backlog = (j.ungraded_remaining ?? 0) > 0 ? ` ${j.ungraded_remaining} older thread${j.ungraded_remaining === 1 ? ' is' : 's are'} still ungraded - check again to grade more.` : ''
      setMsg((j.added > 0 ? `${kept}${dropped}. ${parts.join(' - ')}` : `Nothing new${dropped}. ${parts.join(' - ')}`) + gradedPart + backlog)
    } catch (e) {
      setMsg(writeError(e) + ' Could not confirm the check. Review your threads before checking again.')
    } finally { await load(); setBusy('') }
  }

  async function changeThread(t: Thread, action: 'draft' | 'save' | 'copied' | 'posted' | 'dismiss') {
    if (!state || busy) return
    setBusy(action === 'draft' ? t.id : 'change')
    setCardErr(c => without(c, t.id))
    const error = (message: string) => setCardErr(c => ({ ...c, [t.id]: message }))
    const url = '/api/replies/' + encodeURIComponent(t.id)
    try {
      if (action === 'copied') {
        let copied = false
        try { await navigator.clipboard.writeText(t.draft ?? ''); copied = true } catch { /* offer manual copy below */ }
        window.open(t.url, '_blank', 'noopener,noreferrer')
        if (!copied) { error('Copy failed - select the draft text and copy it by hand.'); return }
        setCopied(t.id); setTimeout(() => setCopied(''), 3000)
      }
      if (action === 'dismiss') {
        await postJson('/api/replies', { action, id: t.id }, acknowledged)
        accept({ ...state, threads: state.threads.filter(row => row.id !== t.id) })
        return
      }
      let patch: Partial<Thread>
      if (action === 'draft') {
        const result = await postJson(url, { action }, (v): v is { draft: string; status: 'draft' } =>
          record(v) && string(v.draft) && !!v.draft.trim() && v.status === 'draft' && !v.error)
        patch = { draft: result.draft, draft_status: result.status }
        setEdits(e => without(e, t.id))
      } else if (action === 'save') {
        const draft = edits[t.id] ?? t.draft ?? ''
        await postJson(url, { action, draft }, acknowledged)
        patch = { draft: draft.trim(), draft_status: 'edited' }
        setEditing(null)
        setEdits(e => without(e, t.id))
      } else {
        await postJson(url, { action: 'mark', status: action }, acknowledged)
        patch = { draft_status: action }
      }
      accept({ ...state, threads: state.threads.map(row => row.id === t.id ? { ...row, ...patch } : row) })
    } catch (e) {
      const note = {
        save: 'Could not confirm the save. Your edits are still here.',
        draft: 'Could not confirm a new draft. Check the saved reply before trying again.',
        copied: 'Copied to your clipboard. Could not confirm the status update.',
        posted: 'Could not confirm the posted status. Check the thread before trying again.',
        dismiss: 'Could not confirm the rejection. Check the list before trying again.',
      }[action]
      error(writeError(e) + ' ' + note)
      await load()
    } finally { setBusy('') }
  }

  if (!state) return <main className="p-6 md:p-10 max-w-4xl">{loadErr
    ? <div className="card p-4 text-sm" role="alert" data-testid="social-load-error"><p className="font-medium">{loadErr}</p><button className="btn-ghost btn-sm mt-2" onClick={() => void load()}>Try again</button></div>
    : <p className="text-[#555]" aria-live="polite">Loading...</p>}</main>
  const anyPlatform = state.platforms.reddit || state.platforms.x
  return (
    <main className="p-6 md:p-10 max-w-4xl">
      <h1 className="text-2xl font-semibold mb-1">Social opportunities</h1>
      {loadErr && <p role="alert" className="text-xs font-medium text-[#a3173f] mb-2" data-testid="social-load-error">{loadErr} Showing the last loaded threads. <button className="underline" onClick={() => void load()}>Try again</button></p>}
      <p className="text-[#555] text-sm mb-6">
        Fresh Reddit and X threads that mention your searches and look like questions. Not every match is your buyer - review each one and decide. Review suggested replies before posting them yourself.
        dazl never posts: you review the reply, edit it, then copy it and post it yourself from your own account.
        Email replies to your outreach are in <a className="underline" href="/app/inbox">Inbox</a>.
      </p>

      {/* Nothing here can work until the operator enables Reddit or X, so only this notice is shown: no searches, no
          check button, no key prompt (threads saved earlier still appear below). */}
      {!anyPlatform && (
        <div className="card p-4 mb-6 text-sm" data-testid="social-coming-soon">
          <p className="font-medium">Coming soon on this workspace</p>
          <p className="text-[#555] mt-1">Reddit and X access is not enabled here, so dazl cannot look for threads yet. There is nothing for you to set up.</p>
        </div>
      )}
      {anyPlatform && !state.consent && (
        <div className="card p-4 mb-6 text-sm text-[#555]">Reddit/X collection needs your consent and your own session in <a className="underline" href="/app/settings">Settings</a> first. Nothing is collected until then.</div>
      )}
      {anyPlatform && !state.has_key && (
        <div className="card p-4 mb-6 text-sm text-[#555]">Reply drafting is currently unavailable. Review your workspace in <a className="underline" href="/app/settings">Settings</a>.</div>
      )}

      {anyPlatform && <ThreadMetrics />}
      {anyPlatform && <div className="card p-6 mb-8">
        <h2 className="font-semibold mb-1">Searches</h2>
        <p className="text-[#555] text-sm mb-3">Up to 5 short searches for the questions your buyers ask, like &quot;outbound tool&quot; or &quot;cold email software&quot;.</p>
        <div className="flex gap-2 mb-3">
          <input className="field min-w-0 flex-1" value={newQuery} onChange={e => setNewQuery(e.target.value)} maxLength={100} placeholder="outbound tool" />
          <button className="btn-primary text-sm" disabled={!!busy || !newQuery.trim()} onClick={() => saveQueries([...state.queries, newQuery.trim()], newQuery)}>Add</button>
        </div>
        {state.queries.map(q => (
          <span key={q} className="inline-flex max-w-full items-center gap-2 text-xs border border-black/15 rounded-full px-3 py-1 mr-2 mb-2">
            <span className="break-all">{q}</span>
            <button className="text-[#999] hover:text-[#111]" aria-label={`Remove search "${q}"`} title="Remove this search" disabled={!!busy} onClick={() => saveQueries(state.queries.filter(x => x !== q))}>x</button>
          </span>
        ))}
        <div className="mt-3">
          <button className="btn-primary text-sm" disabled={!!busy || state.queries.length === 0 || !anyPlatform || !state.consent} onClick={refresh}>
            {busy === 'refresh' ? 'Checking Reddit and X...' : 'Check for new threads'}
          </button>
          {state.has_key && (
            <p className="text-xs text-[#999] mt-2">Checking can grade up to 10 matches for buyer intent. When grading is unavailable, matches are keyword-only.</p>
          )}
        </div>
        {msg && <p role="status" data-testid="social-message" className="text-sm text-[#555] mt-3">{msg}</p>}
      </div>}

      {state.threads.length === 0 ? (
        anyPlatform && <p className="text-sm text-[#999]">No threads yet. Add a search above and check for new threads.</p>
      ) : state.threads.map(t => (
        // One card per thread. One primary action, Approve: before a draft it writes one on your AI key; with a draft it
        // copies the reply and opens the thread so you post it yourself (dazl never posts). Edit draft and Reject beside it.
        <div key={t.id} className="card p-5 sm:p-6 mb-4" data-testid="thread-card">
          <div className="flex flex-wrap items-center gap-2 mb-2 text-xs">
            <Pill tone="plain">{t.platform === 'x' ? 'X' : 'Reddit'}</Pill>
            {t.date && <span className="text-[var(--ink-3)]">{t.date}</span>}
            <span className="text-[var(--ink-3)]">found by &quot;{t.query}&quot;</span>
            {t.buyer_intent === 'yes' && <span className="text-[var(--ink-3)]">buyer intent: model-graded - heuristic, review yourself</span>}
            {t.buyer_intent === 'uncertain' && <span className="text-[var(--ink-3)]">buyer intent: unverified</span>}
            {t.draft_status && <span className="ml-auto" data-testid="draft-status"><Pill tone={t.draft_status === 'posted' ? 'mint' : 'plain'}>{STATUS[t.draft_status]}</Pill></span>}
          </div>
          <a className="font-semibold text-base hover:underline break-words" href={t.url} target="_blank" rel="noopener noreferrer">{t.title}</a>
          <p className="text-sm text-[var(--ink-2)] mt-1 break-words">{t.quote}</p>
          {t.draft !== null && (editing === t.id
            ? <div className="mt-3">
              {cardErr[t.id] && <details className="text-sm mb-2"><summary>Last saved reply</summary><p className="whitespace-pre-wrap break-words">{t.draft}</p></details>}
              <textarea className="field w-full text-sm" rows={5} aria-label="Your reply" readOnly={!!busy} value={edits[t.id] ?? t.draft} onChange={e => setEdits({ ...edits, [t.id]: e.target.value })} maxLength={4000} autoFocus />
              <div className="flex flex-wrap items-center gap-2 mt-2">
                <button className="btn-ghost btn-sm" disabled={!!busy} onClick={() => changeThread(t, 'save')}>Save</button>
                <button className="btn-ghost btn-sm" disabled={!!busy} onClick={() => { setEdits(e => without(e, t.id)); setCardErr(c => ({ ...c, [t.id]: '' })); setEditing(null) }}>Cancel</button>
                <button className="text-xs underline text-[var(--ink-2)] ml-auto" disabled={!!busy || !state.has_key} onClick={() => changeThread(t, 'draft')}>{busy === t.id ? 'Drafting...' : 'Write a new draft'}</button>
              </div>
            </div>
            : <p className="mt-3 text-sm whitespace-pre-wrap break-words rounded-[10px] bg-[#f8f4f0] px-3 py-2.5" data-testid="draft-text">{t.draft}</p>)}
          {cardErr[t.id] && <p role="alert" className="mt-2 text-xs font-medium text-[#a3173f]" data-testid="card-error">{cardErr[t.id]}</p>}
          <div className="mt-3" data-testid="thread-actions">
            {editing !== t.id && <div className="flex flex-wrap items-center gap-2">
              {t.draft === null
                ? <button className="btn-primary btn-sm" disabled={!!busy || !state.has_key} onClick={() => changeThread(t, 'draft')}>{busy === t.id ? 'Drafting...' : 'Approve'}</button>
                : <button className="btn-primary btn-sm" disabled={!!busy} onClick={() => changeThread(t, 'copied')}>{copied === t.id ? 'Copied - paste it in the thread' : 'Approve'}</button>}
              {t.draft !== null && <button className="btn-ghost btn-sm" disabled={!!busy} onClick={() => setEditing(t.id)}>Edit draft</button>}
              <button className="btn-ghost btn-sm" disabled={!!busy} onClick={() => changeThread(t, 'dismiss')}>Reject</button>
              {t.draft !== null && t.draft_status !== 'posted' && <button className="text-xs underline text-[var(--ink-2)] ml-auto" disabled={!!busy} onClick={() => changeThread(t, 'posted')}>I posted it</button>}
            </div>}
            <p className="text-xs text-[var(--ink-2)] mt-2" data-testid="action-hint">{t.draft === null
              ? state.has_key ? 'Approve writes a suggested reply for you to check. Nothing is posted. Reject hides this thread.'
                : 'Reply drafting is currently unavailable. Reject hides this thread.'
              : 'dazl never posts. Approve copies your reply and opens the thread so you post it from your own account. Reject hides this thread.'}</p>
          </div>
        </div>
      ))}
    </main>
  )
}
