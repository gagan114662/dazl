import Link from 'next/link'
import PlanPanel from '../settings/plan-panel'
import { priceDisclosure } from '@/lib/plans'
import { proAllowance } from '@/lib/billing/pro-allowance'

export default function PaidPlan() {
  const sandbox = /^(sk|rk)_test_/.test(process.env.STRIPE_SECRET_KEY ?? '')
  return (
    <div className="max-w-3xl mx-auto space-y-6" data-testid="billing-plan-page">
      <h1 className="text-3xl font-semibold tracking-tight">Plans and pricing</h1>
      {sandbox && <p role="status" className="text-sm">Stripe test mode. Use test payment details only.</p>}
      <PlanPanel billingAvailable disclosure={priceDisclosure()} includedSearches={proAllowance()?.searchesPerMonth ?? 0} />
      <Link href="/app" className="btn-ghost">Go to app</Link>
    </div>
  )
}
