'use client'
import { useRef, useState } from 'react'
import { WAITING_LIST_COPY } from '@/lib/scan/waiting-list-copy'

const unconfirmed = 'We could not confirm whether it started. Try again to check the same request without starting a duplicate.'

// A tab can reload before it sees a job id. Keep just an opaque key so the
// next explicit click checks the same operation, even after a reload.
function retryKey(jobId: string, name: string) {
  const prefix = `retry:${jobId}:`
  try {
    const existing = sessionStorage.getItem(name)
    if (existing?.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(existing.slice(prefix.length))) return existing
  } catch { /* Private browsing can disable storage. */ }
  const key = prefix + crypto.randomUUID()
  try { sessionStorage.setItem(name, key) } catch { /* Still protected in memory. */ }
  return key
}

// A search saved without its own offer is retried with the offer a new search with that request gets (POST /api/scan).
// offer_conflict says there is none: with nothing in saved, Settings has no offer it can use (none, or one cut short);
// with one, the request names, withdraws or leaves unclear a different offer from it.
export function retryProblem(status: number, result: unknown) {
  const answer = result && typeof result === 'object' ? result as Record<string, unknown> : {}
  const reason = answer.error
  if (status >= 500 || status === 408) return unconfirmed
  if (status === 401) return 'Sign in again to continue.'
  if (reason === 'waiting_list') return WAITING_LIST_COPY
  if (status === 403) return 'Ask the workspace owner for permission to start searches.'
  if (reason === 'original_request_missing') return 'This search was saved without its request, so it can’t run again. Start a new search from Home.'
  if (reason === 'offer_conflict') return answer.saved
    ? 'This search’s request doesn’t match what you sell in Settings. Update Settings or start a new search from Home.'
    : 'What you sell is missing or unclear in Settings, so this search can’t run again yet. Update it in Settings, then try again.'
  if (reason === 'original_controls_unavailable') return 'We couldn’t recover your original audience and limits. Start a new search to review them.'
  if (reason === 'invalid_revision') return 'Choose a different description between 3 and 600 characters, or start a new search.'
  if (status === 404) return 'This search is no longer available. Open Leads to choose another search.'
  if (reason === 'over_budget') return 'This search exceeds your limit. Narrow the search before trying again.'
  if (reason === 'scan_active') return 'A search is already running. Open Leads to check its progress.'
  if (reason === 'operation_key_conflict') return 'This search changed. Open Leads to review your existing searches first.'
  if (reason === 'trial_exhausted' || reason === 'quota_exceeded') return 'You’ve reached your search limit. Check your plan in Settings.'
  if (status === 429) return 'Please wait a few minutes before trying again.'
  // The retry route words this refusal itself, before submitting the search.
  if (status === 409 && typeof reason === 'string' && reason.startsWith('This search is still running.')) return 'This search is still running. Open Leads to check progress.'
  return 'We couldn’t restart this search. Please try again later.'
}

type RetryProps = {
  jobId: string
  label?: string
  className?: string
  wrap?: string
  testid?: string
  previousResults?: boolean
  clarify?: string
}

export default function RetrySearch({ jobId, label='Try again', className='btn-primary btn-sm', wrap='mb-4', testid, previousResults=false, clarify }: RetryProps) {
  const active = useRef(false)
  const key = useRef<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const [saveFailed, setSaveFailed] = useState(false)
  const [draft, setDraft] = useState(clarify ?? '')
  const revision = clarify === undefined ? undefined : draft.trim()
  const invalid = revision !== undefined && (revision.length < 3 || revision.length > 600 || revision === clarify?.trim())

  async function retry() {
    if (active.current || invalid) return
    active.current = true
    setBusy(true)
    setError('')
    try {
      // The same edit must reuse its operation after a lost response.
      // Keep private wording out of session storage and URLs.
      const digest = revision === undefined ? '' : Array.from(new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(revision))
      ), b => b.toString(16).padStart(2,'0')).join('')
      const storage = `dazl:retry:${jobId}${digest ? ':' + digest : ''}`
      key.current ??= retryKey(jobId, storage)
      const response = await fetch('/api/scan/retry', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': key.current },
        body:JSON.stringify({job_id:jobId, revised_query:revision}),
        signal: AbortSignal.timeout(20000),
      })
      const result = await response.json().catch(() => null)
      if (response.status === 409 && result?.code === 'discovery_save_failed') {
        setSaveFailed(true)
        return setError(result.error)
      }
      if (!response.ok) return setError(retryProblem(response.status, result))
      if (typeof result?.job_id !== 'string' || !/^[a-f0-9]{24}$/.test(result.job_id)) return setError(unconfirmed)
      // Leads reads its job on page load. A soft route change can retain the old list.
      const destination = new URL(`/app/leads?job_id=${result.job_id}`, window.location.origin)
      if (previousResults) destination.searchParams.set('retry_of', jobId)
      window.location.assign(destination.href)
      try { sessionStorage.removeItem(storage) } catch { /* storage disabled */ }
    } catch {
      setError(unconfirmed)
    } finally {
      active.current = false
      setBusy(false)
    }
  }
  if (saveFailed) return <div className={wrap} role="status">{error} <a className="underline" href={`/app/leads?job_id=${jobId}`}>Review search</a></div>
  return <div className={wrap}>
    {clarify !== undefined && <label className="block mb-3">
      <span className="block text-sm font-medium mb-1">Who are you looking for, where, and what changed?</span>
      <textarea className="field w-full" value={draft} rows={4} maxLength={600} disabled={busy || error === unconfirmed} onChange={event => {
        key.current = null
        setError('')
        setDraft(event.target.value)
      }} />
      <span className="block text-xs mt-1">Include the roles, locations and signals you want to keep. Your offer, exclusions and spending limits carry over.</span>
    </label>}
    <button type="button" className={className} data-testid={testid} disabled={busy || invalid} onClick={() => void retry()}>
      {busy ? 'Starting…' : label}
    </button>
    {error && <p role="alert" className="text-sm mt-2">{error}</p>}
  </div>
}
