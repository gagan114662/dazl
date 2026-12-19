'use client'
import { useEffect, useState } from 'react'
import type { LeftOut } from '@/lib/scan/rejected-left-out'
import InfoTip from '../ui/info-tip'

// Refs #754: the companies this search found and left out because you rejected them, each with its reason and an Undo.
// Undo is the lead card's own (it releases the rejected lead), so a later search can bring the company back.
// Renders nothing when the search left none out, or when the list could not be read. The page mounts one per search (key).
export default function RejectedLeftOut({ jobId }: { jobId: string }) {
  const [list, setList] = useState<{ left_out: LeftOut[]; partial: boolean } | null>(null)
  const [undo, setUndo] = useState<Record<string, 'saving' | 'done' | 'error' | 'limited'>>({})
  useEffect(() => {
    let live = true
    fetch(`/api/scan/rejected?job_id=${encodeURIComponent(jobId)}`)
      .then(r => r.ok ? r.json() : null)
      .then(j => { if (live && Array.isArray(j?.left_out)) setList({ left_out: j.left_out, partial: j.partial === true }) })
      .catch(() => {})
    return () => { live = false }
  }, [jobId])
  if (!list || list.left_out.length === 0) return null
  async function restore(leadId: string) {
    if (undo[leadId] === 'saving' || undo[leadId] === 'done') return
    setUndo(u => ({ ...u, [leadId]: 'saving' }))
    let next: 'done' | 'error' | 'limited' = 'error'
    try {
      const r = await fetch(`/api/leads/${leadId}/quarantine`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20000) })
      next = r.status === 429 ? 'limited' : r.ok && (await r.json())?.quarantined === false ? 'done' : 'error'
    } catch { /* reported below */ }
    setUndo(u => ({ ...u, [leadId]: next }))
  }
  return (
    <div className="text-xs text-[var(--ink-2)] mb-3" data-testid="rejected-left-out">
      <p><strong>Left out because you rejected them</strong><InfoTip>This search found {list.left_out.length === 1 ? 'this company' : 'these companies'} again and left {list.left_out.length === 1 ? 'it' : 'them'} out. Undo restores the lead you rejected, so a later search can bring the company back.{list.partial ? ' This search checked more companies than its record keeps, so some may not be listed.' : ''}</InfoTip></p>
      <ul className="mt-1 space-y-1">
        {list.left_out.map((l, i) => {
          const state = l.lead_id ? undo[l.lead_id] : undefined
          return (
            <li key={l.lead_id ?? `${i}:${l.company}`} className="flex flex-wrap items-center gap-2">
              <span className="[overflow-wrap:anywhere]"><span className="font-semibold text-[var(--ink)]">{l.company}</span>{l.why ? ` · ${l.why}` : ''}</span>
              {state === 'done' ? <span role="status">Undone. A later search can bring it back.</span>
                : l.lead_id ? <button type="button" className="btn-ghost btn-sm" disabled={state === 'saving'} aria-label={`Undo rejection of ${l.company}`} onClick={() => restore(l.lead_id!)}>{state === 'saving' ? 'Restoring…' : 'Undo'}</button>
                : null}
              {state === 'error' && <span role="alert">Couldn’t confirm the change. Refresh before you try again.</span>}
              {state === 'limited' && <span role="alert">Too many changes at once. Wait a minute and try again.</span>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
