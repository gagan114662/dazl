'use client'
import { useEffect, useState } from 'react'
import type { LeftOut } from '@/lib/scan/rejected-left-out'
import InfoTip from '../ui/info-tip'

// Refs #754: the companies this search found and left out because you rejected them, each with its reason and an Undo.
// Undo is the lead card's own (it releases the rejected lead), so a later search can bring the company back.
// The page uses the same read to decide whether it can link to these details.
type RejectionList = { left_out: LeftOut[]; partial: boolean; canUndo: boolean }
type Outcome = 'saving' | 'done' | 'failed' | 'refused' | 'limited' | 'gone'
// What the person is told after each outcome. Each one says only what they can do next.
// A candidate the search recorded without a name still gets a line a person can read.
const shown = (given: string): string => given || 'A company'
const said = (company: string, outcome: Outcome): string => ({
  saving: `Restoring ${company}…`,
  done: `${company} restored. A later search can bring it back.`,
  failed: `Couldn’t undo the rejection of ${company}. Try again.`,
  refused: 'You do not have permission to change this.',
  limited: 'Too many changes at once. Wait a minute and try again.',
  gone: `The rejected lead for ${company} is no longer in your account, so there is nothing to undo here.`,
})[outcome]

export function useRejectedLeftOut(jobId: string | null) {
  const [read, setRead] = useState<{ jobId: string; list: RejectionList | null } | null>(null)
  useEffect(() => {
    if (!jobId) return
    const request = new AbortController()
    fetch(`/api/scan/rejected?job_id=${encodeURIComponent(jobId)}`, { signal: request.signal })
      .then(r => r.ok ? r.json() : null)
      .then(j => {
        if (!request.signal.aborted) setRead({ jobId, list: Array.isArray(j?.left_out) && j.left_out.length > 0
          ? { left_out: j.left_out, partial: j.partial === true, canUndo: j.can_undo === true } : null })
      })
      .catch(() => { if (!request.signal.aborted) setRead({ jobId, list: null }) })
    return () => request.abort()
  }, [jobId])
  return read?.jobId === jobId ? read.list : null
}

export default function RejectedLeftOut({ list }: { list: RejectionList }) {
  const [undo, setUndo] = useState<Record<string, Outcome>>({})
  const [message, setMessage] = useState('')
  async function restore(leadId: string, company: string) {
    if (undo[leadId] === 'saving' || undo[leadId] === 'done') return
    const settle = (outcome: Outcome) => { setUndo(u => ({ ...u, [leadId]: outcome })); setMessage(said(company, outcome)) }
    settle('saving')
    let outcome: Outcome = 'failed'
    try {
      const r = await fetch(`/api/leads/${leadId}/quarantine`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(20000) })
      outcome = r.status === 403 ? 'refused' : r.status === 404 ? 'gone' : r.status === 429 ? 'limited'
        : r.ok && (await r.json())?.quarantined === false ? 'done' : 'failed'
    } catch { /* a failed request is 'failed' */ }
    settle(outcome)
  }
  const one = list.left_out.length === 1
  return (
    <div className="text-xs text-[var(--ink-2)] mb-3" data-testid="rejected-left-out">
      <p><strong>Left out because you rejected them</strong><InfoTip>This search found {one ? 'this company' : 'these companies'} again and left {one ? 'it' : 'them'} out. A company found on more than one page is listed once, and a rejection you have since undone is not listed. {list.canUndo ? 'Undo restores the lead you rejected, so a later search can bring the company back.' : 'Your role can view this list. Someone who can work leads in this workspace can undo a rejection.'}{list.partial ? ' This search checked more companies than its record keeps, so some may not be listed.' : ''}</InfoTip></p>
      <ul className="mt-1 space-y-1">
        {list.left_out.map((l, i) => {
          const state = l.lead_id ? undo[l.lead_id] : undefined
          // A refused or missing lead cannot be undone from here, so its button goes; the reason stays in the status line.
          const offer = list.canUndo && l.lead_id && state !== 'refused' && state !== 'gone'
          return (
            <li key={l.lead_id ?? `${i}:${l.company}`} className="flex flex-wrap items-center gap-2">
              <span className="[overflow-wrap:anywhere]"><span className="font-semibold text-[var(--ink)]">{shown(l.company)}</span>{l.why ? ` · ${l.why}` : ''}{l.found > 1 ? ` · found on ${l.found} pages` : ''}</span>
              {/* The button stays mounted after a successful undo (aria-disabled, not disabled), so keyboard focus is not lost. */}
              {offer && <button type="button" className={`btn-ghost btn-sm${state === 'done' ? ' opacity-60 cursor-default' : ''}`} aria-disabled={state === 'saving' || state === 'done'}
                aria-label={state === 'done' ? `Rejection of ${shown(l.company)} undone` : `Undo rejection of ${shown(l.company)}`} onClick={() => restore(l.lead_id!, shown(l.company))}>
                {state === 'saving' ? 'Restoring…' : state === 'done' ? 'Undone' : 'Undo'}
              </button>}
              {!l.lead_id && <span>The lead you rejected was deleted, so this can’t be undone here.</span>}
            </li>
          )
        })}
      </ul>
      {/* One live region, always in the page, so each result is announced when its text changes. */}
      <p role="status" aria-live="polite" aria-atomic="true" className={message ? 'mt-1' : 'sr-only'} data-testid="rejected-left-out-status">{message}</p>
    </div>
  )
}
