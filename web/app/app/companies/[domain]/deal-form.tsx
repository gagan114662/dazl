'use client'

import { useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import type { CompanyDeal, DealFields } from '@/lib/scan/company-deal'

const fieldNames = ['amount', 'currency', 'stage', 'expectedClose'] as const
const emptyDeal: DealFields = { amount: '', currency: '', stage: '', expectedClose: '' }

export function DealForm({ deal, domain, tenantId }: { deal: CompanyDeal | null; domain: string; tenantId: string }) {
  const router = useRouter()
  const [form, setForm] = useState(() => ({ values: deal ?? emptyDeal, stored: deal ?? emptyDeal }))
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<{ error?: string; saved?: true }>({})
  const changed = fieldNames.filter(field => form.values[field] !== form.stored[field])

  function edit(field: keyof DealFields, value: string) {
    setForm(current => ({ ...current, values: { ...current.values, [field]: value } }))
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || !changed.length) return
    const submitted = form.values
    const fields = Object.fromEntries(changed.map(field => [field, submitted[field]]))
    setPending(true)
    setResult({})
    try {
      const response = await fetch('/api/companies/deal', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...fields, domain, tenantId }),
      })
      if (response.ok) {
        const { terms }: { terms: DealFields } = await response.json()
        setForm(current => {
          const values = { ...terms }
          // Keep edits made after submit; take the server's value for untouched fields.
          for (const field of fieldNames) if (current.values[field] !== submitted[field]) values[field] = current.values[field]
          return { values, stored: terms }
        })
        setResult({ saved: true })
        router.refresh()
      } else {
        const body = await response.json()
        setResult({ error: body.error || 'Could not save the deal. Try again.' })
      }
    } catch {
      setResult({ error: 'Could not save the deal. Try again.' })
    } finally { setPending(false) }
  }

  return (
    <form method="post" onSubmit={save} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          Amount
          <input className="field min-w-0" name="amount" inputMode="decimal" maxLength={20} value={form.values.amount} onChange={event => edit('amount', event.target.value)} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          Currency code
          <input className="field min-w-0" name="currency" placeholder="e.g. CAD" minLength={3} maxLength={3} autoCapitalize="characters" value={form.values.currency} onChange={event => edit('currency', event.target.value)} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          Stage
          <input className="field min-w-0" name="stage" placeholder="e.g. Proposal" maxLength={60} value={form.values.stage} onChange={event => edit('stage', event.target.value)} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          Expected close date
          <input className="field min-w-0" name="expectedClose" type="date" value={form.values.expectedClose} onChange={event => edit('expectedClose', event.target.value)} required />
        </label>
      </div>
      <button className="btn-primary min-h-11" disabled={pending || !changed.length}>{pending ? 'Saving deal…' : 'Save deal'}</button>
      {result.error && <p className="text-sm" role="alert">{result.error}</p>}
      {result.saved && <p className="text-sm" role="status">{changed.length ? 'You have unsaved changes.' : 'Deal saved.'}</p>}
    </form>
  )
}
