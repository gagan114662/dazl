import { SUPPORT_EMAIL } from './site.ts'
// What a customer reads when a search did not finish: one plain sentence and a rerun of the same search.
// The recorded cause (lib/scan/scan-outcome.ts) stays in the scan record and the operational report; it is not shown.
export const SAVE_FAILED_LABEL = 'The search ran, but we couldn’t save all the results'
export const SAVE_FAILED_DETAIL = 'You can still review any companies saved earlier.'
export const SAVE_FAILED_MESSAGE = `${SAVE_FAILED_LABEL}. ${SAVE_FAILED_DETAIL}`
export const SEARCH_PROBLEM = 'This search hit a problem. Try again'
export const SEARCH_PROBLEM_NEXT = { text: 'Try again', href: '/app/leads', rerun: true as const }
// A search that stopped at its spending limit is not a fault: it says so, and how the limit is raised.
// Owner decision 2026-12-12: customers have no limit control; the limit is raised by asking us.
export const SPEND_LIMIT = 'This search hit its spending limit. Contact us to raise it.'
export const SPEND_LIMIT_NEXT = { text: 'Contact us', href: 'mailto:' + SUPPORT_EMAIL + '?subject=' + encodeURIComponent('Raise my search spending limit') }
// #2124: a search cut off mid-run. What it saved is one click away; the search page offers a repeat only where one is allowed.
export function endedEarlyStep(e: { saved: number; href: string }): { label: string; next: { text: string; href: string } } {
  return { label: `This search ended early.${e.saved > 0 ? ` ${e.saved} ${e.saved === 1 ? 'lead is' : 'leads are'} saved.` : ''}`, next: { text: e.saved > 0 ? 'Review saved leads' : 'Open search', href: e.href } }
}
type Run = { group: string; label: string; detail: string | null; next: { text: string; href: string; rerun?: true } | null; spend_limit?: true; save_failed?: true; ended_early?: { saved: number; href: string } }
export function plainRun<T extends Run>(run: T): T {
  if (run.group !== 'technical' || run.save_failed) return run
  if (run.ended_early) return { ...run, ...endedEarlyStep(run.ended_early), detail: null }
  return run.spend_limit ? { ...run, label: SPEND_LIMIT, detail: null, next: { ...SPEND_LIMIT_NEXT } } : { ...run, label: SEARCH_PROBLEM, detail: null, next: { ...SEARCH_PROBLEM_NEXT } }
}
type Campaign = { run?: Run | null; next: { label: string; href: string | null; rerun?: true } }
// A Campaigns card in the same words and with the same one step as the campaign's own page.
export function plainCampaign<C extends Campaign>(c: C): C {
  if (c.run?.group !== 'technical' || c.run.save_failed) return c
  const run = plainRun(c.run)
  if (run.ended_early && run.next) return { ...c, run, next: { label: run.next.text, href: run.next.href } }
  return { ...c, run, next: { ...c.next, label: SEARCH_PROBLEM_NEXT.text, rerun: true as const } }
}
