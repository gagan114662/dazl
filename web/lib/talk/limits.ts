// #2552: the sizes Home's conversation and POST /api/talk agree on. Client-safe: the page imports these, never lib/talk/turn.ts.
export const TALK_MESSAGE_MAX = 600
// The conversation lists at most this many leads for one search; the rest are on Leads.
export const TALK_LEADS_MAX = 20
