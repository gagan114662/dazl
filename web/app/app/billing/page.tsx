import { Suspense } from 'react'
import { connection } from 'next/server'
import { billingAvailable } from '@/lib/beta'
import { PLAN_PRICE_USD_MONTHLY } from '@/lib/plans'
import PlanPanel from '../settings/plan-panel'
import Link from 'next/link'

const INCLUDED = [
  'Search for businesses that may need what you sell.',
  'Review the public proof and source for each lead.',
  'Find a contact when a public route is available.',
  'Write outreach drafts for you to review before anything sends.',
]

export const metadata = { title: 'Plans and pricing - dazl' }

export default function Billing() {
  return <Suspense fallback={<p role="status">Loading plan…</p>}><BillingBody /></Suspense>
}

async function BillingBody() {
  await connection()
  if (billingAvailable()) {
    const sandbox = /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY ?? '')
    return (
      <div className="max-w-3xl mx-auto space-y-6" data-testid="billing-plan-page">
        <h1 className="text-3xl font-semibold tracking-tight">Plans and pricing</h1>
        {sandbox && <p role="status" className="text-sm">Stripe test mode. Use test payment details only.</p>}
        <div>
          <h2 className="text-2xl font-semibold">Dazl Pro · US${PLAN_PRICE_USD_MONTHLY.pro} per month</h2>
          <p className="text-sm text-[var(--ink-2)] mt-2">Renews monthly until canceled. Review the total in Stripe before you subscribe.</p>
        </div>
        <PlanPanel billingAvailable />
        <Link href="/app" className="btn-ghost">Go to app</Link>
      </div>
    )
  }
  return (
    <div className="max-w-3xl mx-auto space-y-6" data-testid="billing-plan-page">
      <header>
        <p className="text-sm font-medium text-[var(--ink-2)] mb-2">Your plan</p>
        <h1 className="text-3xl font-semibold tracking-tight">Plans and pricing</h1>
        <p className="text-[var(--ink-2)] mt-2">Dazl is free during beta. No credit card required.</p>
      </header>

      <section className="card p-6 sm:p-8">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-[var(--ink-2)]">Current plan</p>
            <h2 className="text-2xl font-semibold mt-1">Free beta</h2>
          </div>
          <span className="pill pill-mint">Active</span>
        </div>
        <ul className="mt-6 grid gap-3 text-sm text-[var(--ink-2)] list-disc pl-5">
          {INCLUDED.map(item => <li key={item}>{item}</li>)}
        </ul>
        <div className="mt-6 rounded-xl border border-[var(--line)] bg-white p-4">
          <p className="font-medium">Payments are not available.</p>
          <p className="text-sm text-[var(--ink-2)] mt-1">There is nothing to buy here while the beta is free. Your search and account limits still apply.</p>
        </div>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link href="/app" className="btn-primary">Go to app</Link>
          <Link href="/pricing" className="btn-ghost">View public plan</Link>
        </div>
      </section>
    </div>
  )
}
