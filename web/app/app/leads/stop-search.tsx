'use client'
import { useEffect, useRef, useState } from 'react'
import { keptOnStop } from './search-recovery'

export default function StopSearch({ jobId, onStopped }: { jobId: string; onStopped: (kept: number) => void }) {
  const sending = useRef(false)
  const [state, setState] = useState<'idle' | 'confirm' | 'sending' | 'unconfirmed'>('idle')
  const opened = useRef(false)
  const safeAction = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (opened.current && state !== 'sending') safeAction.current?.focus() }, [state])
  async function stop() {
    if (sending.current) return
    sending.current = true
    setState('sending')
    try {
      const response = await fetch('/api/scan/cancel', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ job_id: jobId }), signal: AbortSignal.timeout(20000),
      })
      const kept = response.ok ? keptOnStop(await response.json()) : null
      if (kept !== null) return onStopped(kept)
    } catch { /* Progress checks continue even if the receipt was lost. */ }
    sending.current = false
    setState('unconfirmed')
  }
  if (state === 'idle') return <button ref={safeAction} type="button" className="btn-ghost btn-sm" onClick={() => { opened.current = true; setState('confirm') }}>Stop this scan</button>
  return <div className="w-full space-y-3">
    {state === 'unconfirmed'
      ? <p role="alert">We couldn’t confirm the stop. Check progress before trying again.</p>
      : <p>Stop this search? You’ll keep any leads already saved. Work already underway may still finish.</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button ref={safeAction} type="button" disabled={state === 'sending'} className="btn-ghost btn-sm" onClick={() => setState('idle')}>{state === 'unconfirmed' ? 'Dismiss' : 'Keep searching'}</button>
      {state !== 'unconfirmed' && <button type="button" disabled={state === 'sending'} className="btn-primary btn-sm" onClick={() => void stop()}>{state === 'sending' ? 'Stopping…' : 'Confirm stop'}</button>}
    </div>
  </div>
}
