// #2552: the sizes Home's conversation and POST /api/talk agree on. Client-safe: the page imports these, never lib/talk/turn.ts.
export const TALK_MESSAGE_MAX = 600
// The conversation lists at most this many leads for one search; the rest are on Leads.
export const TALK_LEADS_MAX = 20
// A lead's company name as the conversation sends it; the page cuts a longer one to this instead of being refused.
export const TALK_COMPANY_MAX = 120
// The longest message a send is taken from without the draft's Send it button (lib/talk/send-gate.ts).
export const SEND_WORDS_MAX = 40
