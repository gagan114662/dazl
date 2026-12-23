'use client'
import { useEffect, useState } from 'react'
import { acknowledged, HttpError, requestJson } from '../request-state'
import { actionFailure } from '../action-failure'

interface Session { public_id: string; created_at: number; last_seen_at: number | null; device: string; current: boolean }
const when = (s: number | null) => s ? new Date(s * 1000).toLocaleString() : 'unknown'
const isSession = (v: unknown): v is Session => !!v && typeof v === 'object'
  && typeof (v as Session).public_id === 'string' && typeof (v as Session).created_at === 'number'
  && ((v as Session).last_seen_at === null || typeof (v as Session).last_seen_at === 'number')
  && typeof (v as Session).device === 'string' && typeof (v as Session).current === 'boolean'
const fetchSessions = (): Promise<Session[] | null> => fetch('/api/auth/sessions').then(r => r.ok ? r.json() : null)
  .then((j: unknown) => {
    if (!j || typeof j !== 'object') return null
    const sessions = (j as { sessions?: unknown }).sessions
    return Array.isArray(sessions) && sessions.every(isSession) ? sessions : null
  }).catch(() => null)

export default function SessionsPanel() {
  const [rows, setRows] = useState<Session[] | null>(null)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { void fetchSessions().then(setRows) }, [])

  async function post(path: string, method: string, body: unknown, done: string) {
    if (busy) return
    setBusy(true); setMsg('')
    try {
      await requestJson(path, acknowledged, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const current = await fetchSessions()
      if (current) setRows(current)
      setMsg(current ? done : `${done} The list could not be refreshed. Reload Settings to see signed-in devices.`)
    } catch (e) {
      if (e instanceof HttpError && e.status === 404 && e.message === 'not_found') {
        const current = await fetchSessions()
        if (current) setRows(current)
        setMsg('That device is no longer signed in.')
      } else setMsg(actionFailure(method === 'DELETE' ? 'the device was signed out' : 'the devices were signed out', e))
    } finally { setBusy(false) }
  }

  if (!rows) return null
  const others = rows.filter(s => !s.current).length
  return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">Signed-in devices</h2>
      <p className="text-[#555] text-sm mb-3">Every place your account is signed in. Signing a device out takes effect on its next click.</p>
      <ul className="text-sm divide-y divide-[var(--line)] mb-3">
        {rows.map(s => (
          <li key={s.public_id} className="flex items-center justify-between gap-3 py-2">
            <span className="min-w-0"><span className="font-medium">{s.device}</span>{s.current ? ' (this device)' : ''}<br /><span className="text-[#555]">Signed in {when(s.created_at)}, last active {when(s.last_seen_at)}</span></span>
            {!s.current && <button className="underline underline-offset-2 shrink-0" disabled={busy} onClick={() => void post('/api/auth/sessions', 'DELETE', { id: s.public_id }, 'Signed out.')}>Sign out</button>}
          </li>
        ))}
      </ul>
      {others > 0 && <button className="btn-primary" disabled={busy} onClick={() => void post('/api/auth/sessions/revoke-all', 'POST', { keep_current: true }, 'Signed out everywhere else.')}>Sign out everywhere else</button>}
      {msg && <p role="status" className="text-sm text-[#555] mt-2">{msg}</p>}
    </div>
  )
}
