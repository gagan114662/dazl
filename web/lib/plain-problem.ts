// What a customer reads when a search did not finish: one plain sentence and a rerun of the same search.
// The recorded cause (lib/scan/scan-outcome.ts) stays in the scan record and the operational report; it is not shown.
export const SEARCH_PROBLEM = 'This search hit a problem. Try again'
export const SEARCH_PROBLEM_NEXT = { text: 'Try again', href: '/app/leads', rerun: true as const }
// A search that stopped at the account's own spending limit is not a fault: it says so, and where the limit is raised.
export const SPEND_LIMIT = 'This search hit your spending limit; raise it to keep going'
export const SPEND_LIMIT_NEXT = { text: 'Raise your limit', href: '/app/settings' }
type Run = { group: string; label: string; detail: string | null; next: { text: string; href: string; rerun?: true } | null; spend_limit?: true }
export function plainRun<T extends Run>(run: T): T {
  if (run.group !== 'technical') return run
  return run.spend_limit ? { ...run, label: SPEND_LIMIT, detail: null, next: { ...SPEND_LIMIT_NEXT } } : { ...run, label: SEARCH_PROBLEM, detail: null, next: { ...SEARCH_PROBLEM_NEXT } }
}
