import { onChatgptTest } from '../llm/chatgpt-test.ts'

// How wide one search goes. Every limit is a number an operator can raise without a code change; none of them is about a
// kind of business or a place. Defaults aim at a hundred or more companies when the market has them; a priced search's spending
// limit, or on the operator's flat plan its question allowance, usually ends it sooner.
const whole = (value: string | undefined, fallback: number, min: number, max: number): number => {
  const n = value !== undefined && /^\d{1,5}$/.test(value.trim()) ? Number(value.trim()) : NaN
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback
}
export interface SearchLimits {
  /** searches the plan itself may ask for, and the total once each kind of buyer has its own set */
  planQueries: number; queries: number
  /** companies one group of pages may name, and how much of each page is read to find them (a list page names many) */
  perGroup: number; pageChars: number
  /** the search ends once this many companies are confirmed, or this many were accepted for research */
  confirmed: number; accepted: number
  /** companies researched at the same time */
  parallel: number
  /** model questions one search plans for on the operator's flat plan, where every answer costs the search nothing; Infinity elsewhere */
  flatPlanQuestions: number
}
export function searchLimits(env: Record<string, string | undefined> = process.env): SearchLimits {
  const parallel = whole(env.DAZL_SEARCH_RESEARCH_PARALLEL, 3, 1, 12)
  // An operator using the subscription shares a single interactive account.
  // Leave capacity for the planner and qualification calls. A lower configured
  // limit still wins, and a provider refusal still stops the run.
  return {
    planQueries: whole(env.DAZL_SEARCH_PLAN_QUERIES, 40, 1, 200),
    queries: whole(env.DAZL_SEARCH_QUERIES, 90, 1, 400),
    perGroup: whole(env.DAZL_SEARCH_COMPANIES_PER_GROUP, 30, 1, 200),
    pageChars: whole(env.DAZL_SEARCH_PAGE_CHARS, 4000, 400, 20000),
    confirmed: whole(env.DAZL_SEARCH_CONFIRMED_STOP, 150, 1, 2000),
    accepted: whole(env.DAZL_SEARCH_ACCEPTED_STOP, 400, 1, 5000),
    parallel: onChatgptTest() ? Math.min(parallel, 2) : parallel,
    // A priced search ends at its spending limit. On the flat plan nothing is priced, so without this a search ran until something
    // outside it stopped it: three benchmark cases used their whole 100 turns and five minutes and ended incomplete (2026-12-22).
    // The search admits companies only while their research fits this many questions (lib/search/hermes-search.ts admissionRoom).
    // 36 is about four companies at eight questions each after the plan and the first sorting: at 40 a Toronto case took on a fifth
    // company late and ended at 289 of its 300 seconds; its first four had ended by 176 seconds (2026-12-22, Claude plan).
    flatPlanQuestions: onChatgptTest() ? whole(env.DAZL_SEARCH_FLAT_PLAN_QUESTIONS, 36, 10, 2000) : Infinity,
  }
}
