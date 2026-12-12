import RetrySearch from './retry-search'
import InfoTip from '../ui/info-tip'
import { FAILED_NO_CHARGE } from '@/lib/scan/cost-line'

export default function FailedSearch({ jobId }: { jobId: string }) {
  return <section role="alert" data-testid="scan-failure" className="border border-red-300 bg-red-50 text-red-950 rounded-lg p-5 mb-4">
    <h2 className="font-semibold mb-2">This search did not finish</h2>
    <p className="text-sm mb-2">Your search settings are saved. Retry runs the same search again.</p>
    <p className="text-sm mb-4"><span data-testid="failed-no-charge">{FAILED_NO_CHARGE}</span> <InfoTip label="About AI provider usage">A search that fails does not use one of your free searches or any of your free allowance. Retrying starts a new search under your usual limits.</InfoTip></p>
    <RetrySearch jobId={jobId} />
  </section>
}
