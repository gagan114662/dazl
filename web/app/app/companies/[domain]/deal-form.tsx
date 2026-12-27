'use client'

import { useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import type { CompanyDeal, DealFields } from '@/lib/scan/company-deal'

const fieldNames = ['amount', 'currency', 'stage', 'expectedClose'] as const
const emptyDeal: DealFields = { amount: '', currency: '', stage: '', expectedClose: '' }
type DealConflict = { kind: 'create' | 'money'; current: DealFields }
type FormState = { values: DealFields; stored: DealFields | null; conflict?: DealConflict }

function sameMoney(a: DealFields, b: DealFields) {
  return a.amount.trim() === b.amount.trim() && a.currency.trim().toUpperCase() === b.currency.trim().toUpperCase()
}

export function DealForm({ deal, domain, tenantId }: { deal: CompanyDeal | null; domain: string; tenantId: string }) {
  const router = useRouter()
  const [form, setForm] = useState<FormState>(() => ({ values: deal ?? emptyDeal, stored: deal }))
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<{ error?: string; saved?: true }>({})
  const { conflict } = form
  const creating = !form.stored && conflict?.kind !== 'create'
  const compare = conflict?.kind === 'create' ? conflict.current : form.stored ?? emptyDeal
  const changed = fieldNames.filter(field => form.values[field] !== compare[field])
  const saveLabel = conflict?.kind === 'create' ? 'Save entered deal terms' : conflict ? 'Save entered amount and currency' : 'Save deal'

  function edit(field: keyof DealFields, value: string) {
    setForm(current => ({ ...current, values: { ...current.values, [field]: value } }))
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending || (!changed.length && !conflict)) return
    const submitted = form.values
    const fields = Object.fromEntries(changed.map(field => [field, submitted[field]]))
    const original = conflict?.current ?? form.stored
    if (conflict?.kind === 'money') Object.assign(fields, { amount: submitted.amount, currency: submitted.currency })
    if (original && ('amount' in fields || 'currency' in fields)) {
      Object.assign(fields, { originalAmount: original.amount, originalCurrency: original.currency })
    }
    setPending(true)
    setResult({})
    try {
      const response = await fetch('/api/companies/deal', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...fields, ...(creating ? { create: true } : {}), domain, tenantId }),
      })
      if (response.ok) {
        const { terms }: { terms: DealFields } = await response.json()
        setForm(current => {
          const values = { ...terms }
          for (const field of fieldNames) if (current.values[field] !== submitted[field]) values[field] = current.values[field]
          // A pending money edit keeps its pair if the response carries different saved money.
          if (!sameMoney(current.values, submitted) && !sameMoney(terms, submitted) && !sameMoney(current.values, terms)) {
            values.amount = current.values.amount
            values.currency = current.values.currency
            return { values, stored: terms, conflict: { kind: 'money', current: terms } }
          }
          return { values, stored: terms }
        })
        setResult({ saved: true })
        router.refresh()
      } else {
        const body: { error?: string; current?: DealFields } = await response.json()
        const current = body.current
        if (response.status === 409 && current) {
          setForm(previous => ({ ...previous, conflict: { kind: previous.conflict?.kind ?? (creating ? 'create' : 'money'), current } }))
        } else {
          setResult({ error: body.error || 'Could not save the deal. Try again.' })
        }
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
      {conflict && (
        <p className="break-words text-sm" role="alert">
          {conflict.kind === 'create'
            ? `A deal was already saved: ${conflict.current.amount} ${conflict.current.currency}, ${conflict.current.stage}, expected close ${conflict.current.expectedClose}. Review before saving your terms.`
            : `The saved amount and currency are ${conflict.current.amount} ${conflict.current.currency}. Review before saving your terms.`}
        </p>
      )}
      <button className="btn-primary min-h-11" disabled={pending || (!changed.length && !conflict)}>{pending ? 'Saving deal…' : saveLabel}</button>
      {result.error && <p className="text-sm" role="alert">{result.error}</p>}
      {result.saved && <p className="text-sm" role="status">{changed.length || conflict ? 'You have unsaved changes.' : 'Deal saved.'}</p>}
    </form>
  )
}
