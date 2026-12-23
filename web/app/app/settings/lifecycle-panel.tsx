'use client'
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { DeleteControls, retainedSentence, confirmMatches, type LifecycleStatus } from './lifecycle-delete-controls'
import { acknowledged, HttpError, postJson, record, UnexpectedResponse } from '../request-state'
import { actionFailure } from '../action-failure'
import type { DeletionState } from '@/lib/tenant/lifecycle'

type Status = LifecycleStatus
type DeletionReceipt = {
  ok: true
  state: DeletionState
  workspace_kind: 'team' | 'personal'
  retained: Record<string, number> | null
  suppressions: 'retain' | 'erase'
}
const isNumberMap = (v: unknown): v is Record<string, number> => record(v) && Object.values(v).every(n => typeof n === 'number' && Number.isFinite(n))
const isLifecycleStatus = (v: unknown): v is Status => {
  if (!record(v) || typeof v.tenant !== 'string' || !isNumberMap(v.tables)
    || !Array.isArray(v.always_retained) || !v.always_retained.every(x => typeof x === 'string')) return false
  const optionalBoolean = (x: unknown) => x === undefined || typeof x === 'boolean'
  const optionalString = (x: unknown) => x === undefined || typeof x === 'string'
  if (!optionalBoolean(v.can_delete) || !optionalBoolean(v.deletion_available)
    || (v.workspace_kind !== undefined && v.workspace_kind !== 'personal' && v.workspace_kind !== 'team')
    || !optionalString(v.workspace_name) || (v.deletion_blocked !== undefined && v.deletion_blocked !== null && typeof v.deletion_blocked !== 'string')) return false
  if (v.deletion === null) return true
  if (!record(v.deletion) || typeof v.deletion.state !== 'string' || typeof v.deletion.requested_at !== 'number'
    || typeof v.deletion.requested_by !== 'string' || !record(v.deletion.policy)
    || (v.deletion.policy.suppressions !== 'retain' && v.deletion.policy.suppressions !== 'erase')
    || (v.deletion.retained !== null && !isNumberMap(v.deletion.retained))
    || (v.deletion.completed_at !== null && typeof v.deletion.completed_at !== 'number')) return false
  return true
}
const readLifecycle = (): Promise<Status | null> => fetch('/api/tenant/lifecycle').then(r => r.ok ? r.json() : null)
  .then((v: unknown) => isLifecycleStatus(v) ? v : null).catch(() => null)

function isDeletionReceipt(v: unknown): v is DeletionReceipt {
  return record(v) && v.ok === true && !v.error
    && (v.state === 'requested' || v.state === 'revoked' || v.state === 'cancelled' || v.state === 'erased' || v.state === 'completed')
    && (v.workspace_kind === 'team' || v.workspace_kind === 'personal')
    && (v.suppressions === 'retain' || v.suppressions === 'erase')
    && (v.retained === null || (record(v.retained) && Object.values(v.retained).every(n => typeof n === 'number')))
}

export default function LifecyclePanel() {
  const router = useRouter()
  const doneRef = useRef<HTMLDivElement>(null)
  const [s, setS] = useState<Status | null>(null)
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState('')
  const [sup, setSup] = useState<'retain' | 'erase'>('retain')
  const name = s?.workspace_name
  // The erased workspace can no longer answer status requests, even when the account survives.
  const [done, setDone] = useState<{ team: boolean; retained: Record<string, number> | null; suppressions: 'retain' | 'erase' } | null>(null)
  useEffect(() => {
    if (!done) return
    const root = doneRef.current
    const btn = root?.querySelector('button') as HTMLElement | null
    btn?.focus()
    const trap = (e: KeyboardEvent) => { if (e.key === 'Tab' && root) { e.preventDefault(); btn?.focus() } }
    root?.addEventListener('keydown', trap)
    return () => root?.removeEventListener('keydown', trap)
  }, [done])
  useEffect(() => { void readLifecycle().then(next => { if (next) setS(next) }) }, [])
  async function refresh() {
    const next = await readLifecycle()
    if (next) setS(next)
  }
  async function del() {
    if (!s || busy || (!s.deletion && !confirmMatches(name, confirm))) return
    setBusy(true); setMsg('')
    try {
      const r = await fetch('/api/tenant/lifecycle/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm_tenant: s.tenant, suppressions: sup }) })
      const j: unknown = await r.json().catch(() => null)
      const step = record(j) && typeof j.state === 'string' ? j.state : null
      if (!r.ok) {
        const e = new HttpError(r.status, j)
        setMsg(e.message === 'reauth_required' ? 'Confirm it is you first (top of this page).'
          : `${actionFailure('deletion went through', e)}${step ? ` (at "${step}"; press again to resume)` : ''}`)
      } else if (isDeletionReceipt(j)) {
        if (j.state === 'completed') {
          setDone({ team: j.workspace_kind === 'team', retained: j.retained, suppressions: j.suppressions })
          return
        }
        setMsg(`Deletion is at "${j.state}" - press again to resume it.`)
      } else throw new UnexpectedResponse()
      if (step) await refresh()
    } catch (e) {
      setMsg(actionFailure('deletion went through', e))
    } finally { setBusy(false) }
  }
  async function signOut() {
    if (busy) return
    setBusy(true); setMsg('')
    try {
      await postJson('/api/auth/signout', {}, acknowledged)
      router.push('/')
    } catch (e) {
      setMsg(actionFailure('you were signed out', e))
    } finally { setBusy(false) }
  }
  async function continueToWorkspace() {
    // Authentication refuses the first request naming the erased workspace and clears that session choice.
    // Make that request a harmless read before navigating to Settings.
    try {
      const r = await fetch('/api/workspace')
      if (!r.ok && r.status !== 401) throw new Error('Workspace could not be opened')
      window.location.reload()
    } catch { setMsg('Could not open your workspace. Try again.') }
  }
  if (done) {
    const noun = done.team ? 'workspace' : 'account'
    const title = done.team ? 'Workspace deleted' : 'Account deleted'
    const retained = done.retained && retainedSentence(done.team ? Object.fromEntries(Object.entries(done.retained).filter(([, n]) => n > 0)) : done.retained)
    return (
      <div ref={doneRef} role="dialog" aria-modal="true" aria-label={title} className="fixed inset-0 z-50 bg-[#faf7f2] overflow-y-auto">
        <div className="max-w-xl mx-auto p-6 pt-24">
          <div className="card p-6">
            <h2 className="font-semibold mb-1">{done.team ? title : 'Your data'}</h2>
            <p className="text-sm">{done.team ? 'Your account and other workspaces are unchanged.' : 'This account is deleted.'}</p>
            {retained && <p className="text-xs text-[#666] mt-1">Kept after deletion: {retained}.{done.suppressions === 'retain' ? ` The opt-out list was kept, and stays suppressed if this ${noun} is ever restored.` : ' The opt-out list was erased with everything else.'}</p>}
            <div className="mt-3 text-sm">
              {done.team ? <button className="btn-primary" onClick={() => void continueToWorkspace()}>Continue to your workspace</button>
                : <button className="btn-primary" disabled={busy} onClick={() => void signOut()}>Sign out</button>}
            </div>
            {msg && <p role="alert" className="text-sm text-dazl-alert mt-2">{msg}</p>}
          </div>
        </div>
      </div>
    )
  }
  if (!s) return null
  const rows = Object.entries(s.tables)
  return (
    <div className="card p-6 mb-4">
      <h2 className="font-semibold mb-1">Your data</h2>
      <p className="text-sm text-[#555]">An export of the data this workspace holds: sign-in records are left out, stored credentials are redacted, and internal conversion markers are generalized. Deleting removes it all except the records listed under what is kept.</p>
      {rows.length > 0 && <p className="text-xs text-[#666] mt-2">{rows.length} kinds of records, {rows.reduce((a, [, n]) => a + n, 0).toLocaleString()} records in all.</p>}
      <div className="flex flex-wrap gap-3 mt-3 text-sm">
        <button className="btn-primary" onClick={() => { setMsg(''); void fetch('/api/tenant/lifecycle/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(async r => {
          if (!r.ok) { const j = await r.json().catch(() => ({})); setMsg(j.error === 'reauth_required' ? 'Confirm it is you first (top of this page).' : j.error || 'Export failed'); return }
          const blob = await r.blob(); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'dazl-export.json'; a.click(); URL.revokeObjectURL(a.href)
        }) }}>Download my data</button>
      </div>
      <DeleteControls s={s} sup={sup} setSup={setSup} confirm={confirm} setConfirm={setConfirm} name={name} busy={busy} onDelete={() => void del()} />
      {msg && <p role="status" className="text-sm text-[#555] mt-2">{msg}</p>}
    </div>
  )
}
