// What the test-account fixture controls (app/app/leads/verification-fixture.tsx) do with a route response. Pure, so it
// is tested without a browser (test/fixture-action-result.test.ts).

// After a successful first-touch or real-company check (#1036) create, open its play so the lead is on screen under "Needs your review" (the
// past-scans list is not refreshed in place). Any other action, a failure or a malformed id: stay.
export function fixtureNextUrl(method: 'POST' | 'DELETE', action: string | undefined, ok: boolean, body: unknown): string | null {
  if (!ok || method !== 'POST' || (action !== 'first_touch' && action !== 'work_email_real') || !body || typeof body !== 'object') return null
  const jobId = (body as { jobId?: unknown }).jobId
  return typeof jobId === 'string' && /^[a-f0-9]{24}$/.test(jobId) ? `/app/leads?job_id=${jobId}` : null
}

export function fixtureFailureMessage(status: number | null, body: unknown): string {
  const code = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  if (code === 'stale_fixture') return 'This fixture uses a previous test inbox. Nothing was changed. Remove the fixture explicitly before creating it again.'
  // Both refusals come from the first-touch fixture's cleanup, which a plain "remove the verification fixture" also runs
  // first; a refusal stops the whole cleanup, so nothing of any fixture was removed.
  if (code === 'send_in_flight') return 'Nothing was removed: a message to the first-touch fixture lead is still sending or its outcome is uncertain. Resolve it first, then remove the fixtures.'
  if (code === 'recent_send') return 'Nothing was removed: a message to the first-touch fixture lead was sent recently and still counts toward the send limits (24 hours, or 7 days for a first touch). Try again after that.'
  if (code === 'bad_input') return 'Enter a company name, its website (https://...) and 1-4 buyer roles separated by ";".'
  if (code === 'staging_only') return 'Only on staging.'
  if (code === 'site_not_read') { const why = (body as { reason?: unknown }).reason; return `The site crawl read nothing usable${typeof why === 'string' && why ? `: ${why.slice(0, 200)}` : ''}. Nothing to look up on this company.` }
  if (code === 'check_in_flight') return 'Nothing was removed: a crawl or a Find work email lookup on a check is still running. Try again in a minute.'
  if (code === 'lookup_in_flight') return 'Nothing was removed: a Find work email lookup on the fixture lead is still running. Try again in a minute.'
  if (status === 429) return 'Too many requests. Wait a minute and try again.'
  return status ? `That did not work (error ${status}). Try again.` : 'That did not work: no response. Check your connection and try again.'
}
