'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { WORKSPACE_SWITCHED_KEY } from '@/lib/search-entry'
import type { WorkspaceGoal } from '@/lib/db/workspace-goal'

type View = { goal: WorkspaceGoal | null; tenantId: string; canEdit: boolean }
const endpoint = '/api/home/goal'

export default function HomeGoal() {
  const [view, setView] = useState<View | 'failed' | null>(null)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const workspace = useRef<string | null>(null)
  const read = useRef<AbortController | null>(null)
  const write = useRef<AbortController | null>(null)
  const focusAction = useRef(false)
  const descriptionInput = useRef<HTMLTextAreaElement>(null)

  useEffect(() => { if (editing) descriptionInput.current?.focus() }, [editing])

  const forgetWorkspace = useCallback(() => {
    workspace.current = null
    write.current?.abort()
    write.current = null
    focusAction.current = false
    setEditing(false)
    setBusy(false)
    setError('')
    setStatus('')
    setView(null)
  }, [])

  const load = useCallback(() => {
    read.current?.abort()
    const controller = new AbortController()
    read.current = controller
    void fetch(endpoint, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]), cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error('Goal load failed')
        const value: View = await response.json()
        // A same-workspace check must not replace an in-progress edit or a newer save.
        if (controller.signal.aborted || value.tenantId === workspace.current) return
        forgetWorkspace()
        workspace.current = value.tenantId
        setView(value)
      })
      .catch(() => {
        if (!controller.signal.aborted) { forgetWorkspace(); setView('failed') }
      })
  }, [forgetWorkspace])

  const reloadAfterSwitch = useCallback(() => {
    forgetWorkspace()
    load()
  }, [forgetWorkspace, load])

  useEffect(() => {
    const switched = (event: StorageEvent) => { if (event.key === WORKSPACE_SWITCHED_KEY) reloadAfterSwitch() }
    const visible = () => { if (document.visibilityState === 'visible') load() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) load() }
    window.addEventListener('storage', switched)
    window.addEventListener('pageshow', restored)
    document.addEventListener('visibilitychange', visible)
    load()
    return () => {
      read.current?.abort()
      write.current?.abort()
      window.removeEventListener('storage', switched)
      window.removeEventListener('pageshow', restored)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [load, reloadAfterSwitch])

  async function save(goal: WorkspaceGoal | null) {
    if (!view || view === 'failed' || write.current || view.tenantId !== workspace.current) return
    const controller = new AbortController()
    write.current = controller
    const fallback = goal ? 'Could not save your goal. Try again.' : 'Could not clear your goal. Try again.'
    setBusy(true)
    setError('')
    setStatus('')
    try {
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
        body: JSON.stringify({ tenantId: view.tenantId, goal }),
      })
      if (controller.signal.aborted) return
      if (response.status === 409) { reloadAfterSwitch(); return }
      if (!response.ok) {
        const failure: { error?: string } = await response.json()
        if (!controller.signal.aborted) setError(response.status === 403 ? 'Your workspace role cannot change the goal.' : failure.error || fallback)
        return
      }
      const saved: { goal: WorkspaceGoal | null } = await response.json()
      if (controller.signal.aborted) return
      focusAction.current = true
      setView({ ...view, goal: saved.goal })
      setEditing(false)
      setStatus(saved.goal ? 'Goal saved.' : 'Goal cleared.')
    } catch { if (!controller.signal.aborted) setError(fallback) }
    finally {
      if (write.current === controller) { write.current = null; setBusy(false) }
    }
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
