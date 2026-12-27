'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { WorkspaceGoal } from '@/lib/db/workspace-goal'

type View = { goal: WorkspaceGoal | null; tenantId: string; canEdit: boolean }
const endpoint = '/api/home/goal'

export default function HomeGoal() {
  const [view, setView] = useState<View | 'failed' | null>(null)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const focusAction = useRef(false)
  const descriptionInput = useRef<HTMLTextAreaElement>(null)

  useEffect(() => { if (editing) descriptionInput.current?.focus() }, [editing])

  useEffect(() => {
    const controller = new AbortController()
    void fetch(endpoint, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error('Goal load failed')
        const value: View = await response.json()
        if (!controller.signal.aborted) setView(value)
      })
      .catch(() => { if (!controller.signal.aborted) setView('failed') })
    return () => controller.abort()
  }, [])

  async function save(goal: WorkspaceGoal | null) {
    if (!view || view === 'failed' || busy) return
    const fallback = goal ? 'Could not save your goal. Try again.' : 'Could not clear your goal. Try again.'
    setBusy(true)
    setError('')
    setStatus('')
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tenantId: view.tenantId, goal }),
      })
      if (!response.ok) {
        const failure: { error?: string } = await response.json()
        setError(response.status === 403 ? 'Your workspace role cannot change the goal.' : failure.error || fallback)
        return
      }
      const saved: { goal: WorkspaceGoal | null } = await response.json()
      focusAction.current = true
      setView({ ...view, goal: saved.goal })
      setEditing(false)
      setStatus(saved.goal ? 'Goal saved.' : 'Goal cleared.')
    } catch { setError(fallback) }
    finally { setBusy(false) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    void save({ description: String(fields.get('description')), target: Number(fields.get('target')), dueDate: String(fields.get('dueDate')) })
  }

  const goal = view && view !== 'failed' ? view.goal : null
  return (
    <section aria-labelledby="workspace-goal-heading" className={`mb-8 rounded-xl border border-[var(--line)] bg-[var(--canvas)] px-4 py-3 ${editing ? '' : 'flex flex-wrap items-center gap-x-3'}`}>
      <h2 id="workspace-goal-heading" className={`shrink-0 text-sm font-semibold ${!editing && goal ? 'max-sm:basis-full' : ''}`}>Workspace goal</h2>
      {view === null ? <p className="mt-1 text-sm text-[var(--ink-2)]">Loading goal…</p> : view === 'failed' ? (
        <p role="status" className="mt-1 text-sm text-[var(--ink-2)]">Your goal could not be loaded. Reload Home to try again.</p>
      ) : editing ? (
        <form method="post" onSubmit={submit} className="mt-2">
          <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-end gap-3">
            <label className="grid min-w-0 flex-[2_1_14rem] gap-1 text-sm">
              Description
              <textarea name="description" rows={1} defaultValue={goal?.description} className="field min-w-0 min-h-11 resize-y [field-sizing:content]" required ref={descriptionInput} />
            </label>
            <label className="grid min-w-0 flex-[1_1_7rem] gap-1 text-sm">
              Target number
              <input name="target" type="number" step="any" defaultValue={goal?.target} className="field min-w-0 min-h-11" required />
            </label>
            <label className="grid min-w-0 flex-[1_1_9rem] gap-1 text-sm">
              Due date
              <input name="dueDate" type="date" defaultValue={goal?.dueDate} className="field min-w-0 min-h-11" required />
            </label>
            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn-primary min-h-11">{busy ? 'Saving…' : 'Save goal'}</button>
              <button type="button" className="btn-ghost min-h-11" onClick={() => {
                focusAction.current = true
                setEditing(false)
                setError('')
              }}>Cancel</button>
            </div>
          </fieldset>
        </form>
      ) : (
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3">
          <p className="min-w-0 py-1 text-sm text-[var(--ink-2)] [overflow-wrap:anywhere]">
            {goal ? <>{goal.description} · <span className="whitespace-nowrap">Target {goal.target}</span> · <span className="whitespace-nowrap">Due <time dateTime={goal.dueDate}>{goal.dueDate}</time></span></> : 'No goal set.'}
          </p>
          {view.canEdit && <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost min-h-11" disabled={busy} ref={node => {
              if (node && focusAction.current) { node.focus(); focusAction.current = false }
            }} onClick={() => { setEditing(true); setError(''); setStatus('') }}>{goal ? 'Edit goal' : 'Add goal'}</button>
            {goal && <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={() => void save(null)}>{busy ? 'Clearing…' : 'Clear goal'}</button>}
          </div>}
        </div>
      )}
      {error && <p role="alert" className="mt-2 w-full text-sm">{error}</p>}
      <p role="status" className="sr-only">{status}</p>
    </section>
  )
}
