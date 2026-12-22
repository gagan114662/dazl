'use client'
// #1038: the bar above the Leads list for the rows ticked in it. It sends nothing itself: it runs the actions the page
// hands it (leads-client.tsx), one lead at a time and at most BULK_MAX per press (runBulk, leads-bulk.ts). The rows
// themselves still carry no action; one lead's proof and its own actions stay in the panel beside the list. The bar
// has Reject and Push to CRM only: a draft is made from the lead's own card (owner decision 2026-12-12).
import { useEffect, useMemo, useRef, useState } from 'react'
import { BULK_MAX, bulkRunner, bulkProgress, bulkSummary, type BulkActions, type BulkKind, type BulkResult } from './leads-bulk.ts'

export function LeadsBulkBar({ chosen, actions, scope, note, onDone, onClear, reasons }: {
  chosen: string[]                               // ids of the ticked rows still in the list, in list order
  actions: BulkActions
  reasons?: { label: string; code: string }[]
  scope: string                                  // the search and tab the selection belongs to
  note: string                                   // the last result, kept by the list with the selection
  onDone: (scope: string, results: Record<string, BulkResult>, note: string) => void
  onClear: () => void
}) {
  const [progress, setProgress] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [reason, setReason] = useState('')
  const result = useRef<HTMLParagraphElement>(null)
  // Leaving stops the run: when the bar unmounts (another tab or search, or the list itself goes) or its scope changes,
  // nothing more is sent for rows the person can no longer see.
  const runner = useMemo(() => bulkRunner(), [])
  useEffect(() => () => runner.cancel(), [runner, scope])
  // Reject asks once before it runs. Focus follows the question, and comes back to Reject on Cancel.
  const confirm = useRef<HTMLButtonElement>(null), reject = useRef<HTMLButtonElement>(null), cancelled = useRef(false)
  useEffect(() => {
    if (confirming) confirm.current?.focus()
    else if (cancelled.current) { cancelled.current = false; reject.current?.focus() }
  }, [confirming])

  async function run(kind: BulkKind) {
    const act = actions[kind]
    if (!act || runner.busy() || chosen.length === 0 || (kind === 'reject' && reason && reasons && !reasons.some(option => option.label === reason))) return
    const started = scope
    const ids = [...chosen]
    setProgress(bulkProgress(kind, 0, ids.length))
    try {
      const out = await runner.run(ids, id => act(id, kind === 'reject' && reasons ? reason : undefined), { onStep: (n, total) => setProgress(bulkProgress(kind, n, total)) })
      if (out) onDone(started, out.results, bulkSummary(kind, ids.length, out.results, out))
      // The rows acted on may have left the list, and the bar's buttons with them: focus goes to the result, never to
      // nowhere. Not after the person left for another tab or search: their focus is theirs.
      if (out && !out.cancelled) result.current?.focus()
    } finally {
      setProgress('')
      setConfirming(false)
      setReason('')
    }
  }

  const running = progress !== ''
  // aria-disabled, not disabled: the pressed button keeps focus while the run is on its way.
  const quiet = { 'aria-disabled': running, type: 'button' as const }
  return (
    <div className="lead-bulk">
      {chosen.length > 0 && <div className="lead-bulk-bar" role="group" aria-label="Actions for selected leads" data-testid="bulk-bar">
        <span data-testid="bulk-count"><strong>{chosen.length}</strong> selected <span className="lead-bulk-cap">(up to {BULK_MAX} at a time)</span></span>
        {confirming
          ? <>
            <span>Reject {chosen.length === 1 ? 'this lead' : `these ${chosen.length} leads`}? You can undo each one under Rejected.</span>
            {reasons && <label>Reason <select aria-label="Reason for rejection" value={reason} disabled={running} onChange={e => setReason(e.target.value)}>
              <option value="">No reason</option>
              {reasons.map(option => <option key={option.code} value={option.label}>{option.label}</option>)}
            </select></label>}
            <button {...quiet} ref={confirm} data-testid="bulk-reject-confirm" disabled={!!(reason && reasons && !reasons.some(option => option.label === reason))} className="btn-primary btn-sm" onClick={() => void run('reject')}>Reject {chosen.length}</button>
            <button {...quiet} data-testid="bulk-reject-cancel" className="btn-ghost btn-sm" onClick={() => { if (!running) { cancelled.current = true; setConfirming(false); setReason('') } }}>Cancel</button>
          </>
          : <>
            {actions.reject && <button {...quiet} ref={reject} data-testid="bulk-reject" className="btn-ghost btn-sm" title="Moves the selected leads to Rejected. Each can be undone." onClick={() => { if (!running) setConfirming(true) }}>Reject</button>}
            {actions.push && <button {...quiet} data-testid="bulk-push" className="btn-ghost btn-sm" title="Sends each selected lead to your connected CRM." onClick={() => void run('push')}>Push to CRM</button>}
            <button {...quiet} data-testid="bulk-clear" className="btn-ghost btn-sm" onClick={() => { if (!running) onClear() }}>Clear selection</button>
          </>}
      </div>}
      <p ref={result} tabIndex={-1} role="status" aria-live="polite" data-testid="bulk-result" className="lead-bulk-note">{progress || note}</p>
    </div>
  )
}
