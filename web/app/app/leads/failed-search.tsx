import RetrySearch from './retry-search'
import { SPEND_LIMIT, SPEND_LIMIT_NEXT } from '@/lib/plain-problem'

// spendLimit: the search stopped at the account's own spending limit (not a fault): say so and point at where it is raised.
export default function FailedSearch({ jobId, spendLimit = false }: { jobId: string; spendLimit?: boolean }) {
  if (spendLimit) return <section role="alert" data-testid="scan-failure" data-reason="spend-limit" className="border border-red-300 bg-red-50 text-red-950 rounded-lg p-5 mb-4">
    <h2 className="font-semibold mb-2">{SPEND_LIMIT}</h2>
    <p className="text-sm mb-4">Your search settings and the leads found so far are saved.</p>
    <a className="btn-primary btn-sm" href={SPEND_LIMIT_NEXT.href} data-testid="raise-limit">{SPEND_LIMIT_NEXT.text}</a>
  </section>
  return <section role="alert" data-testid="scan-failure" className="border border-red-300 bg-red-50 text-red-950 rounded-lg p-5 mb-4">
    <h2 className="font-semibold mb-2">This search did not finish</h2>
    <p className="text-sm mb-4">Your search settings are saved. Try again runs the same search.</p>
    <RetrySearch jobId={jobId} />
  </section>
}
