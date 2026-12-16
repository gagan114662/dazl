import { Suspense } from 'react'
import { connection } from 'next/server'
import { billingAvailable } from '@/lib/beta'
import ReauthGate from '../settings/reauth-gate'
import PaidPlan from './paid-plan'
import PlanPanel from '../settings/plan-panel'
import Link from 'next/link'

import { FREE_BETA_TERMS } from '@/lib/legal/policy'

export const metadata = { title: 'Plans and pricing - dazl' }

export default function Billing() {
  return <Suspense fallback={<p role="status">Loading plan…</p>}><ReauthGate /><BillingBody /></Suspense>
}

async function BillingBody() {
  await connection()
  if (billingAvailable()) return <PaidPlan />
  return (
    <div className="max-w-3xl mx-auto space-y-6" data-testid="billing-plan-page">
      <header>
        <p className="text-sm font-medium text-[var(--ink-2)] mb-2">Your plan</p>
        <h1 className="text-3xl font-semibold tracking-tight">Plans and pricing</h1>
        <p className="text-[var(--ink-2)] mt-2">Free during beta. No credit card required.</p>
      </header>

      <PlanPanel billingAvailable={false} />
      <section className="rounded-2xl bg-dazl-ink p-6 text-dazl-canvas sm:p-8">
        <h2 className="font-[family-name:var(--font-dazl-display)] text-3xl">What happens after beta?</h2>
        <p className="mt-3 font-medium">Payments are not available during the free beta.</p>
        <p className="mt-3 max-w-xl text-sm leading-relaxed">{FREE_BETA_TERMS}</p>
        <Link href="/pricing" className="mt-4 inline-flex min-h-11 items-center underline underline-offset-4">See what’s included</Link>
      </section>
      <Link href="/app" className="btn-primary">Go to app</Link>
    </div>
  )
}
