// What a customer reads when a search did not finish: one plain sentence and a rerun of the same search.
// The recorded cause (lib/scan/scan-outcome.ts) stays in the scan record and the operational report; it is not shown.
export const SEARCH_PROBLEM = 'This search hit a problem. Try again'
export const SEARCH_PROBLEM_NEXT = { text: 'Try again', href: '/app/leads', rerun: true as const }
type Run = { group: string; label: string; detail: string | null; next: { text: string; href: string; rerun?: true } | null }
export function plainRun<T extends Run>(run: T): T {
  return run.group === 'technical' ? { ...run, label: SEARCH_PROBLEM, detail: null, next: { ...SEARCH_PROBLEM_NEXT } } : run
}
