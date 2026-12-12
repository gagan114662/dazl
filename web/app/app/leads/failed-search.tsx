import RetrySearch from './retry-search'

export default function FailedSearch({ jobId }: { jobId: string }) {
  return <section role="alert" data-testid="scan-failure" className="border border-red-300 bg-red-50 text-red-950 rounded-lg p-5 mb-4">
    <h2 className="font-semibold mb-2">This search did not finish</h2>
    <p className="text-sm mb-4">Your search settings are saved. Retry runs the same search again.</p>
    <RetrySearch jobId={jobId} />
  </section>
}
