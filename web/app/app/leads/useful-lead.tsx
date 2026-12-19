'use client'
import { useRef, useState } from 'react'

// A feedback decision is separate from confirming evidence or approving a draft.
export default function UsefulLead({ leadId, company, feedbackId, onChange }: {
  leadId: string
  company: string
  feedbackId: string | null
  onChange: (id: string | null) => void
}) {
  const busy = useRef(false)
  const [state, setState] = useState<'idle' | 'saving' | 'error'>('idle')
  async function toggle() {
    if (busy.current) return
    busy.current = true
    setState('saving')
    try {
      const response = await fetch(`/api/leads/${leadId}/feedback`, {
        method: feedbackId ? 'DELETE' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(feedbackId ? { useful: true, id: feedbackId } : { useful: true, verdict: 'accept' }),
      })
      if (!response.ok) throw new Error()
      const data = await response.json()
      if (feedbackId ? data?.reset !== true : typeof data?.feedback?.id !== 'string' || !data.feedback.id) throw new Error()
      onChange(feedbackId ? null : data.feedback.id)
      setState('idle')
    } catch {
      setState('error')
    } finally {
      busy.current = false
    }
  }
  return <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-2)]">
    <button type="button" className="btn-ghost btn-sm min-h-11" disabled={state === 'saving'} onClick={toggle}
      aria-label={feedbackId ? `Undo useful mark for ${company}` : `Mark useful for ${company}`}>
      {feedbackId ? 'Undo' : 'Mark useful'}
    </button>
    <span role="status">{state === 'saving' ? 'Saving…' : feedbackId ? 'Marked useful' : 'Helps rank future matches'}</span>
    {state === 'error' && <span role="alert">Couldn’t confirm your feedback. Refresh to check or try again.</span>}
  </div>
}
