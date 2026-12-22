'use client'
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { DeleteControls, retainedSentence, confirmMatches, type LifecycleStatus } from './lifecycle-delete-controls'

type Status = LifecycleStatus

export default function LifecyclePanel() {
  const router = useRouter()
  const doneRef = useRef<HTMLDivElement>(null)
  const [s, setS] = useState<Status | null>(null)
  const [msg, setMsg] = useState('')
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
  useEffect(() => {
    void fetch('/api/tenant/lifecycle').then(async r => { if (r.ok) setS(await r.json()) }).catch(() => null)
  }, [])
  async function refresh() { const r = await fetch('/api/tenant/lifecycle'); if (r.ok) setS(await r.json()) }
  async function del() {
    if (!s?.deletion && !confirmMatches(name, confirm)) return // a new deletion needs the typed confirmation; resuming one already confirmed does not
    const r = await fetch('/api/tenant/lifecycle/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirm_tenant: s?.tenant ?? '', suppressions: sup }) })
    const j = await r.json().catch(() => ({}))
    if (r.ok && j.state === 'completed') { setMsg(''); setDone({ team: j.workspace_kind === 'team', retained: j.retained ?? null, suppressions: j.suppressions }); return }
    if (r.ok) { setMsg(`Deletion is at "${j.state}" - press again to resume it.`) }
    else setMsg(j.error === 'reauth_required' ? 'Confirm it is you first (top of this page).' : `${j.error || 'A step failed'}${j.state ? ` (at "${j.state}"; press again to resume)` : ''}`)
    await refresh()
  }
  async function signOut() { await fetch('/api/auth/signout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null); router.push('/') }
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
                : <button className="btn-primary" onClick={() => void signOut()}>Sign out</button>}
            </div>
            {msg && <p role="status" className="text-sm mt-2">{msg}</p>}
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
      <DeleteControls s={s} sup={sup} setSup={setSup} confirm={confirm} setConfirm={setConfirm} name={name} onDelete={() => void del()} />
      {msg && <p className="text-sm text-[#555] mt-2">{msg}</p>}
    </div>
  )
}
