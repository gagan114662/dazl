// How wide one search goes. Every limit is a number an operator can raise without a code change; none of them is about a
// kind of business or a place. Defaults aim at a hundred or more companies when the market has them.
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
}
export function searchLimits(env: Record<string, string | undefined> = process.env): SearchLimits {
  return {
    planQueries: whole(env.DAZL_SEARCH_PLAN_QUERIES, 40, 1, 200),
    queries: whole(env.DAZL_SEARCH_QUERIES, 90, 1, 400),
    perGroup: whole(env.DAZL_SEARCH_COMPANIES_PER_GROUP, 30, 1, 200),
    pageChars: whole(env.DAZL_SEARCH_PAGE_CHARS, 4000, 400, 20000),
    confirmed: whole(env.DAZL_SEARCH_CONFIRMED_STOP, 150, 1, 2000),
    accepted: whole(env.DAZL_SEARCH_ACCEPTED_STOP, 400, 1, 5000),
    // #2326: the operator's own test route researches as many companies at once as any other search, so its first confirmed
    // buyer arrives as soon as a customer's would. The gateway's slots bound the load: a question still refused as busy after
    // its retries skips only its company, and the result says companies went unchecked.
    parallel: whole(env.DAZL_SEARCH_RESEARCH_PARALLEL, 3, 1, 12),
  }
}
