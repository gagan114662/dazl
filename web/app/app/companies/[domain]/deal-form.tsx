'use client'

import { useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import type { CompanyDeal } from '@/lib/scan/company-deal'

export function DealForm({ deal, domain, tenantId }: { deal: CompanyDeal | null; domain: string; tenantId: string }) {
  const router = useRouter()
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<{ error?: string; saved?: true }>({})

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    const fields = Object.fromEntries(new FormData(event.currentTarget))
    setPending(true)
    setResult({})
    try {
      const response = await fetch('/api/companies/deal', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...fields, domain, tenantId }),
      })
      if (response.ok) {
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
          <input className="field min-w-0" name="amount" inputMode="decimal" maxLength={20} defaultValue={deal?.amount} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          Currency code
          <input className="field min-w-0" name="currency" placeholder="e.g. CAD" minLength={3} maxLength={3} autoCapitalize="characters" defaultValue={deal?.currency} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          Stage
          <input className="field min-w-0" name="stage" placeholder="e.g. Proposal" maxLength={60} defaultValue={deal?.stage} required />
        </label>
        <label className="grid min-w-0 gap-1 text-sm font-medium">
          Expected close date
          <input className="field min-w-0" name="expectedClose" type="date" defaultValue={deal?.expectedClose} required />
        </label>
      </div>
      <button className="btn-primary min-h-11" disabled={pending}>{pending ? 'Saving deal…' : 'Save deal'}</button>
      {result.error && <p className="text-sm" role="alert">{result.error}</p>}
      {result.saved && <p className="text-sm" role="status">Deal saved.</p>}
    </form>
  )
}
