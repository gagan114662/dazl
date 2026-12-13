// The company agent's settings, in one place: which model researches a company and how hard it thinks, how many model
// calls run at once and how they back off, and how much time, how many turns, searches and pages one company and one
// search get. What a call is metered at is not a setting: it is the model's listed price (lib/scan/spend-cap.ts). Every number is a setting an operator can change without a code change; none is about a kind of business,
// a place or a job. The switch itself is DAZL_COMPANY_AGENT=2.
type Env = Record<string, string | undefined>

const whole = (value: string | undefined, fallback: number, min: number, max: number): number => {
  const n = value !== undefined && /^\d{1,7}$/.test(value.trim()) ? Number(value.trim()) : NaN
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback
}

/** The model a company's research agent runs on, and the efforts it may be asked to think at (ops/hermes_buyer_gateway.py
 *  holds the same list and refuses anything else). */
export const RESEARCH_MODEL_DEFAULT = 'claude-fable-5-2'
export const RESEARCH_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ResearchEffort = (typeof RESEARCH_EFFORTS)[number]
export const RESEARCH_EFFORT_DEFAULT: ResearchEffort = 'high'
export const TIME_RANGES = ['day', 'week', 'month', 'year'] as const
export type TimeRange = (typeof TIME_RANGES)[number]
export const TIME_RANGE_DAYS: Record<TimeRange, number> = { day: 1, week: 7, month: 31, year: 365 }

export interface GovernorSettings {
  /** model calls in flight at once, at most */
  maxInFlight: number
  /** the least time between two calls starting */
  startGapMs: number
  /** the first wait after a rate limit; it doubles with each further one, up to backoffMaxMs */
  backoffMs: number
  backoffMaxMs: number
  /** this long without a rate limit, and the number of calls in flight is let up by one again */
  recoverMs: number
}

export interface CompanyAgentConfig {
  model: string
  effort: ResearchEffort
  /** the longest answer one turn may be (what the model thinks counts toward it) */
  maxTokens: number
  governor: GovernorSettings
  /** how long one model call may take, and how long the one last turn after the time is up may take */
  callTimeoutMs: number
  lastTurnMs: number
  /** a call the service could not complete (not a rate limit) is asked again this many times */
  transientRetries: number
  /** the search's wall-clock target, counted from when the search began */
  searchMs: number
  /** no company is started with less than this left of the search's time */
  startMarginMs: number
  /** how long a company stays held by the worker researching it without a renewal (after that another worker may take it) */
  leaseMs: number
  /** one company's time box and its allowances */
  companyMs: number
  turns: number
  queries: number
  reads: number
  /** companies researched at once (0: one and a half times the model calls in flight) */
  parallel: number
  /** requests to the free search service in flight, queries in one request, and the least time between two requests */
  searchesAtOnce: number
  queriesPerRequest: number
  searchGapMs: number
  readsAtOnce: number
  /** how long a page read may take before the agent is told to carry on without it */
  readWaitMs: number
  /** how much of a page one read shows (a longer page comes in parts), and how long a turn's prompt may grow */
  pageChars: number
  promptBytes: number
  /** how recent a public item must be to stand as the dated reason */
  reasonDays: number
  /** whether the search service takes max_age_days (so the agent may ask for recent results only) */
  searchTakesAge: boolean
}

export const companyAgentEnabled = (env: Env = process.env): boolean => env.DAZL_COMPANY_AGENT === '2'

export function companyAgentConfig(env: Env = process.env): CompanyAgentConfig {
  const effort = (env.DAZL_COMPANY_AGENT_EFFORT ?? '').trim().toLowerCase() as ResearchEffort
  const maxInFlight = whole(env.DAZL_MODEL_MAX_IN_FLIGHT, 8, 1, 64)
  const days = whole(env.DAZL_DATED_REASON_DAYS, 90, 1, 3650)
  return {
    model: (env.DAZL_COMPANY_AGENT_MODEL ?? '').trim() || RESEARCH_MODEL_DEFAULT,
    effort: RESEARCH_EFFORTS.includes(effort) ? effort : RESEARCH_EFFORT_DEFAULT,
    maxTokens: whole(env.DAZL_COMPANY_AGENT_MAX_TOKENS, 12000, 1000, 32000),
    governor: {
      maxInFlight,
      startGapMs: whole(env.DAZL_MODEL_START_GAP_MS, 300, 0, 60_000),
      backoffMs: whole(env.DAZL_MODEL_BACKOFF_MS, 2000, 1, 600_000),
      backoffMaxMs: whole(env.DAZL_MODEL_BACKOFF_MAX_MS, 60_000, 1, 3_600_000),
      recoverMs: whole(env.DAZL_MODEL_RECOVER_MS, 30_000, 1, 3_600_000),
    },
    callTimeoutMs: whole(env.DAZL_MODEL_CALL_TIMEOUT_MS, 300_000, 1000, 900_000),
    lastTurnMs: whole(env.DAZL_COMPANY_AGENT_LAST_TURN_MS, 45_000, 1, 600_000),
    transientRetries: whole(env.DAZL_MODEL_RETRIES, 2, 0, 10),
    searchMs: whole(env.DAZL_COMPANY_AGENT_SEARCH_MINUTES, 14, 1, 240) * 60_000,
    startMarginMs: whole(env.DAZL_COMPANY_AGENT_START_MARGIN_SECONDS, 45, 0, 3600) * 1000,
    leaseMs: whole(env.DAZL_COMPANY_AGENT_LEASE_SECONDS, 90, 5, 3600) * 1000,
    companyMs: whole(env.DAZL_COMPANY_AGENT_COMPANY_MINUTES, 6, 1, 240) * 60_000,
    turns: whole(env.DAZL_COMPANY_AGENT_TURNS, 30, 2, 200),
    queries: whole(env.DAZL_COMPANY_AGENT_QUERIES, 8, 0, 200),
    reads: whole(env.DAZL_COMPANY_AGENT_READS, 30, 1, 500),
    parallel: whole(env.DAZL_COMPANY_AGENT_PARALLEL, 0, 0, 200) || Math.ceil(maxInFlight * 1.5),
    searchesAtOnce: whole(env.DAZL_COMPANY_AGENT_SEARCHES_AT_ONCE, 3, 1, 50),
    queriesPerRequest: whole(env.DAZL_COMPANY_AGENT_QUERIES_PER_REQUEST, 3, 1, 3),
    searchGapMs: whole(env.DAZL_COMPANY_AGENT_SEARCH_GAP_MS, 0, 0, 600_000),
    readsAtOnce: whole(env.DAZL_COMPANY_AGENT_READS_AT_ONCE, 12, 1, 100),
    readWaitMs: whole(env.DAZL_COMPANY_AGENT_READ_WAIT_MS, 40_000, 1, 600_000),
    pageChars: whole(env.DAZL_COMPANY_AGENT_PAGE_CHARS, 12_000, 1000, 200_000),
    promptBytes: whole(env.DAZL_COMPANY_AGENT_PROMPT_BYTES, 120_000, 20_000, 190_000),
    reasonDays: days,
    searchTakesAge: env.DAZL_SEARCH_MAX_AGE === '1',
  }
}
