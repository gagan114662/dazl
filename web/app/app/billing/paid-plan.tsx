import Link from 'next/link'
import { PLAN_PRICE_USD_MONTHLY } from '@/lib/plans'
import PlanPanel from '../settings/plan-panel'

export default function PaidPlan() {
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
