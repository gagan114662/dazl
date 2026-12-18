'use client'
import { useRef, useState } from 'react'

const unconfirmed = 'We could not confirm whether it started. Try again to check the same request without starting a duplicate.'

// A tab can reload before it sees a job id. Keep just an opaque key so the
// next explicit click checks the same operation, even after a reload.
function retryKey(jobId: string) {
  const name = `dazl:retry:${jobId}`
  const prefix = `retry:${jobId}:`
  try {
    const existing = sessionStorage.getItem(name)
    if (existing?.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(existing.slice(prefix.length))) return existing
  } catch { /* Private browsing can disable storage. */ }
  const key = prefix + crypto.randomUUID()
  try { sessionStorage.setItem(name, key) } catch { /* Still protected in memory. */ }
  return key
}

function retryProblem(status: number, reason: unknown) {
  if (status >= 500 || status === 408) return unconfirmed
  if (status === 401) return 'Sign in again to continue.'
  if (status === 403) return 'Ask the workspace owner for permission to start searches.'
  if (status === 404) return 'This search is no longer available. Open Leads to choose another search.'
  if (reason === 'over_budget') return 'This search exceeds your limit. Narrow the search before trying again.'
  if (reason === 'scan_active') return 'A search is already running. Open Leads to check its progress.'
  if (reason === 'operation_key_conflict') return 'This search changed. Open Leads to review your existing searches first.'
  if (reason === 'trial_exhausted' || reason === 'quota_exceeded') return 'You’ve reached your search limit. Check your plan in Settings.'
  if (status === 429) return 'Please wait a few minutes before trying again.'
  // The retry route returns one of these plain refusals before submitting the search.
  if (status === 409 && typeof reason === 'string') {
    if (reason.startsWith('The previous search has an uncertain charge.')) return 'We need to check the previous search before it can be repeated. Contact support.'
    if (reason.startsWith('This search is still running.')) return 'This search is still running. Open Leads to check progress.'
    if (reason.startsWith('The original selling offer is missing.')) return 'Your original offer is missing. Update what you sell in Settings and start a new search.'
  }
  return 'We couldn’t restart this search. Please try again later.'
}

type RetryProps = {
  jobId: string
  label?: string
  className?: string
  wrap?: string
  testid?: string
  previousResults?: boolean
}

export default function RetrySearch({ jobId, label='Try again', className='btn-primary btn-sm', wrap='mb-4', testid, previousResults=false }: RetryProps) {
  const active = useRef(false)
  const key = useRef<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function retry() {
    if (active.current) return
    active.current = true
    setBusy(true)
    setError('')
    try {
      key.current ??= retryKey(jobId)
      const response = await fetch('/api/scan/retry', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': key.current },
        body:JSON.stringify({job_id:jobId}),
        signal: AbortSignal.timeout(20000),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok) return setError(retryProblem(response.status, result?.error))
      if (typeof result?.job_id !== 'string' || !/^[a-f0-9]{24}$/.test(result.job_id)) return setError(unconfirmed)
      // Leads reads its job on page load. A soft route change can retain the old list.
      const destination = new URL(`/app/leads?job_id=${result.job_id}`, window.location.origin)
      if (previousResults) destination.searchParams.set('retry_of', jobId)
      window.location.assign(destination.href)
      try { sessionStorage.removeItem(`dazl:retry:${jobId}`) } catch { /* storage disabled */ }
    } catch {
      setError(unconfirmed)
    } finally {
      active.current = false
      setBusy(false)
    }
  }
  return <div className={wrap}>
    <button type="button" className={className} data-testid={testid} disabled={busy} onClick={() => void retry()}>
      {busy ? 'Starting…' : label}
    </button>
    {error && <p role="alert" className="text-sm mt-2">{error}</p>}
  </div>
}
