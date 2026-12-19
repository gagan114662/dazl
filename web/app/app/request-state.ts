'use client'
import { useCallback, useEffect, useRef, useState } from 'react'

export const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
export const string = (v: unknown): v is string => typeof v === 'string'
export const nullableText = (v: unknown): v is string | null => v === null || string(v)
export const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
export const acknowledged = (v: unknown): v is { ok: true } => record(v) && v.ok === true && !v.error

export class HttpError extends Error {
  status: number
  constructor(status: number, body: unknown) {
    super(record(body) && string(body.error) && body.error.trim() ? body.error : `Request failed (error ${status}).`)
    this.status = status
  }
}
export class UnexpectedResponse extends Error {}
type Shape<T> = (data: unknown) => data is T

// A successful HTTP response is not a receipt unless it matches this operation.
// Callers may retry a read, but no failure path here replays a write.
export async function requestJson<T>(url: string, valid: Shape<T>, options: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { cache: 'no-store', ...options })
  const result: unknown = await response.json().catch(() => null)
  if (!response.ok) throw new HttpError(response.status, result)
  if (!valid(result)) throw new UnexpectedResponse('Unexpected response')
  return result
}
export const postJson = <T>(url: string, body: unknown, valid: Shape<T>) =>
  requestJson(url, valid, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export function readError(name: string, e: unknown) {
  const start = `Could not load ${name}`
  if (e instanceof HttpError) {
    if (e.status === 401) return `${start}. Your session may have expired. Sign in again.`
    if (e.status === 403) return `${start}. Check your workspace access.`
    return `${start} (error ${e.status}).`
  }
  return e instanceof UnexpectedResponse ? `${start} (unexpected response).` : `${start}. Check your connection.`
}

export function writeError(e: unknown) {
  if (e instanceof HttpError) {
    if (e.status === 401) return 'Sign in again to make changes.'
    if (e.status === 403) return 'You don’t have permission to make this change.'
    return /[.!?]$/.test(e.message) ? e.message : e.message + '.'
  }
  return e instanceof UnexpectedResponse ? 'Dazl returned an unexpected response.' : 'The connection was interrupted.'
}

// Retain the last confirmed data on error. A read started before a newer receipt
// or retry must not overwrite it, even if the old response finishes last.
export function useSnapshot<T>(url: string, name: string, valid: Shape<T>) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const active = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    active.current?.abort()
    const ctl = new AbortController()
    active.current = ctl
    setLoading(true)
    try {
      const next = await requestJson(url, valid, { signal: ctl.signal })
      if (!ctl.signal.aborted) { setData(next); setError(''); return next }
    } catch (e) {
      if (!ctl.signal.aborted) setError(readError(name, e))
    } finally { if (!ctl.signal.aborted) setLoading(false) }
  }, [url, name, valid])
  useEffect(() => {
    let disposed = false
    void Promise.resolve().then(() => { if (!disposed) return reload() })
    return () => { disposed = true; active.current?.abort() }
  }, [reload])
  const accept = (next: T) => {
    active.current?.abort()
    setLoading(false)
    setData(next)
  }
  return { data, error, loading, reload, accept }
}
