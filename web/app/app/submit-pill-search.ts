import { SEARCH_WORKSPACE_HEADER } from '@/lib/search-entry'
export function isSearchJob(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{24}$/.test(value)
}

export async function submitPillSearch(body: { offer: string; query: string; icp?: object; reviewed?: true }, workspace: string) {
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
  const response = await fetch('/api/scan', {
    method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': key, [SEARCH_WORKSPACE_HEADER]: workspace },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
  })
  const answer = await response.json().catch(() => null)
  if (response.ok && isSearchJob(answer?.job_id)) return { kind: 'started', job: answer.job_id } as const
  // Never send a second start to find out what happened to the first one.
  if (response.ok || !answer || (response.status >= 500 && !answer.error)) return { kind: 'unconfirmed' } as const
  return { kind: 'refused', status: response.status, answer } as const
}
