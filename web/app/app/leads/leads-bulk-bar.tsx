'use client'
// #1038: the bar above the Leads list for the rows ticked in it. It sends nothing itself: it runs the actions the page
// hands it (leads-client.tsx), one lead at a time and at most BULK_MAX per press (runBulk, leads-bulk.ts). The rows
// themselves still carry no action; one lead's proof and its own actions stay in the panel beside the list.
import { useEffect, useRef, useState } from 'react'
import type { ApproveState } from '@/lib/scan/lead-card'
import { BULK_MAX, runBulk, bulkProgress, bulkSummary, type BulkActions, type BulkKind, type BulkResult } from './leads-bulk.ts'

export function LeadsBulkBar({ chosen, actions, canApprove, scope, note, onDone, onClear }: {
  chosen: { id: string; gate: ApproveState }[]   // the ticked rows still in the list, in list order
  actions: BulkActions
  canApprove: boolean
  scope: string                                  // the search and tab the selection belongs to
  note: string                                   // the last result, kept by the list with the selection
  onDone: (scope: string, results: Record<string, BulkResult>, note: string) => void
  onClear: () => void
}) {
  const [progress, setProgress] = useState('')
  const [confirming, setConfirming] = useState(false)
  const busy = useRef(false)
  const result = useRef<HTMLParagraphElement>(null)
  const current = useRef(scope)
  useEffect(() => { current.current = scope }, [scope])
  // Reject asks once before it runs. Focus follows the question, and comes back to Reject on Cancel.
  const confirm = useRef<HTMLButtonElement>(null), reject = useRef<HTMLButtonElement>(null), cancelled = useRef(false)
  useEffect(() => {
    if (confirming) confirm.current?.focus()
    else if (cancelled.current) { cancelled.current = false; reject.current?.focus() }
  }, [confirming])

  async function run(kind: BulkKind) {
    const act = actions[kind]
    if (!act || busy.current || chosen.length === 0) return
    busy.current = true
    const started = scope
    // Approve runs only where the lead's own card would allow it; the rest keep their reason and are never sent.
    const skipped: Record<string, BulkResult> = {}
    const ids: string[] = []
    for (const row of chosen) {
      if (kind === 'approve' && !row.gate.ok) skipped[row.id] = { ok: false, text: row.gate.reason }
      else ids.push(row.id)
    }
    setProgress(bulkProgress(kind, 0, ids.length))
    try {
      const out = await runBulk(ids, act, {
        halt: () => current.current !== started,
        onStep: (n, total) => setProgress(bulkProgress(kind, n, total)),
      })
      const results = { ...skipped, ...out.results }
      onDone(started, results, bulkSummary(kind, chosen.length, results, out))
    } finally {
      busy.current = false
      setProgress('')
      setConfirming(false)
      // The rows acted on may have left the list, and the bar with them: focus goes to the result, never to nowhere.
      result.current?.focus()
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
            <button {...quiet} ref={confirm} data-testid="bulk-reject-confirm" className="btn-primary btn-sm" onClick={() => void run('reject')}>Reject {chosen.length}</button>
            <button {...quiet} data-testid="bulk-reject-cancel" className="btn-ghost btn-sm" onClick={() => { if (!running) { cancelled.current = true; setConfirming(false) } }}>Cancel</button>
          </>
          : <>
            {canApprove && actions.approve && <button {...quiet} data-testid="bulk-approve" className="btn-primary btn-sm" title="Writes a draft for each selected lead to review in Outreach. Nothing is sent." onClick={() => void run('approve')}>Approve</button>}
            {actions.reject && <button {...quiet} ref={reject} data-testid="bulk-reject" className="btn-ghost btn-sm" title="Moves the selected leads to Rejected. Each can be undone." onClick={() => { if (!running) setConfirming(true) }}>Reject</button>}
            {actions.push && <button {...quiet} data-testid="bulk-push" className="btn-ghost btn-sm" title="Sends each selected lead to your connected CRM." onClick={() => void run('push')}>Push to CRM</button>}
            <button {...quiet} data-testid="bulk-clear" className="btn-ghost btn-sm" onClick={() => { if (!running) onClear() }}>Clear selection</button>
          </>}
      </div>}
      <p ref={result} tabIndex={-1} role="status" aria-live="polite" data-testid="bulk-result" className="lead-bulk-note">{progress || note}</p>
    </div>
  )
}
