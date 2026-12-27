'use client'

import { useState, useTransition, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'

export function RenewalForm({ domain, tenantId, renewalDate }: { domain: string; tenantId: string; renewalDate: string | null }) {
  const router = useRouter()
  const [draft, setDraft] = useState<string | null>(null)
  const [refreshing, refresh] = useTransition()
  const savedDate = renewalDate ?? ''
  const date = draft ?? savedDate
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<{ error?: string; saved?: true }>({})
  const canSave = !pending && !refreshing && !!draft && draft !== savedDate

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSave) return
    const fallback = 'Could not save the renewal date. Try again.'
    setPending(true)
    setResult({})
    try {
      const response = await fetch('/api/companies/renewal', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ domain, tenantId, renewalDate: date }),
      })
      if (!response.ok) {
        const body: { error?: string } = await response.json()
        setResult({ error: body.error || fallback })
        return
      }
      setResult({ saved: true })
      refresh(() => {
        setDraft(null)
        router.refresh()
      })
    } catch { setResult({ error: fallback }) }
    finally { setPending(false) }
  }

  return (
    <form method="post" onSubmit={save} className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid max-w-full gap-1 text-sm font-medium">
          Renewal date
          <input className="field min-w-0" name="renewalDate" type="date" value={date} disabled={pending || refreshing} required onChange={event => {
            const value = event.currentTarget.value
            setDraft(value === savedDate ? null : value)
            setResult({})
          }} />
        </label>
        <button type="submit" className="btn-primary min-h-11" disabled={!canSave}>
          {pending || refreshing ? 'Saving…' : renewalDate || result.saved ? 'Save renewal date' : 'Mark as customer'}
        </button>
      </div>
      {result.error && <p role="alert" className="text-sm">{result.error}</p>}
      {result.saved && <p role="status" className="text-sm">Renewal date saved.</p>}
    </form>
  )
}
