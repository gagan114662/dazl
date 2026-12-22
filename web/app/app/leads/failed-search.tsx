import RetrySearch from './retry-search'
import { SPEND_LIMIT, SPEND_LIMIT_NEXT } from '@/lib/plain-problem'

// spendLimit: the search stopped at its spending limit (not a fault): say so and give the address that raises it.
export default function FailedSearch({ jobId, spendLimit = false, clarify }: { jobId: string; spendLimit?: boolean; clarify?: string }) {
  if (spendLimit) return <section role="alert" data-testid="scan-failure" data-reason="spend-limit" className="border border-red-300 bg-red-50 text-red-950 rounded-lg p-5 mb-4">
    <h2 className="font-semibold mb-2">{SPEND_LIMIT}</h2>
    <p className="text-sm mb-4">Your search settings and the leads found so far are saved.</p>
    <a className="btn-primary btn-sm" href={SPEND_LIMIT_NEXT.href} data-testid="raise-limit">{SPEND_LIMIT_NEXT.text}</a>
  </section>
  if (clarify !== undefined) return <section className="card p-5 mb-4" data-testid="scan-clarify">
    <h2 className="font-semibold mb-2">Your search needs more detail</h2>
    <p role="status" className="text-sm mb-4">We couldn’t confirm the audience or the buying signal. You can describe both in your own language.</p>
    <RetrySearch jobId={jobId} clarify={clarify} label="Start revised search" wrap="" />
  </section>
  // #2124: a failed search is never charged to the person (owner rule 2026-12-12, lib/billing/trial-budget.ts failedUncharged);
  // a search on the workspace's own AI account may still be billed by that provider, so only dazl's charge is ruled out.
  return <section role="alert" data-testid="scan-failure" className="border border-red-300 bg-red-50 text-red-950 rounded-lg p-5 mb-4">
    <h2 className="font-semibold mb-2">This search did not finish</h2>
    <p className="text-sm mb-4">dazl didn’t charge you for it, and your search settings are saved. Try again runs the same search.</p>
    <RetrySearch jobId={jobId} />
  </section>
}
