// #2552: what dazl says in Home's conversation, built only from what the account's own reads returned. Plain words: no
// internal names, record ids or step counters, and a missing date, contact or source is said, never filled in.
import { leadCardSummary } from '../../../lib/scan/lead-card.ts'
import type { CardLead } from '../../../lib/scan/opportunity.ts'
import type { ListedCompany } from '../../../lib/search/company-base.ts'
import { plainResearchText } from '../leads/plain-research-text.ts'

export interface TalkLead { id: string; company: string; why: string | null; date: string; contact: string | null; source: { url: string; host: string } | null; quote: string | null; draft: { ok: true } | { ok: false; reason: string } }
export interface TalkCompany { name: string; place: string; website: string | null; phone: string | null; email: string | null }

const QUOTE_MAX = 280
const clip = (s: string, max: number) => s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '\u2026'
const sentence = (s: string) => /[.!?\u2026]$/.test(s) ? s : `${s}.`
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const httpUrl = (u: string) => { try { const x = new URL(u); return x.protocol === 'http:' || x.protocol === 'https:' } catch { return false } }

// One row of GET /api/leads as the conversation shows it: the Leads card's own summary (lib/scan/lead-card.ts), so the
// two pages never disagree about a lead's reason, date, contact or whether it can be drafted.
export function talkLead(row: CardLead & { id: string; name?: string; published_at?: string | null; fit_rationale?: string | null }): TalkLead {
  const c = leadCardSummary(row)
  const quote = plainResearchText(row.evidence_excerpt)
  return {
    id: row.id, company: c.company,
    why: plainResearchText(c.why),
    date: c.date,
    contact: c.contact,
    source: httpUrl(c.sourceUrl) ? { url: c.sourceUrl, host: c.sourceHost } : null,
    quote: quote ? clip(quote.replace(/\s+/g, ' ').trim(), QUOTE_MAX) : null,
    draft: c.approve,
  }
}

const kind = (k: string) => k.replace(/^b2b_/, '').replaceAll('_', ' ')
export function talkCompany(c: ListedCompany): TalkCompany {
  const place = [c.category ? kind(c.category) : null, c.city, c.region?.replace(/^[A-Z]{2}-/, '')].filter(Boolean).join(', ')
  return { name: c.name, place, website: c.website && httpUrl(c.website) ? c.website : null, phone: c.listed_phone, email: c.listed_email }
}

export const GREETING_NEW = 'Tell me what you sell and who you want to reach. One sentence is enough, and I will start looking.'
export const GREETING = 'Who do you want to reach? Tell me in your own words, and I will start looking.'
export const ASK_SELLS = 'First, tell me in a few words what you sell.'
export const NO_DRAFT = 'There is no email on screen to send yet. Ask me to write to one of the companies first.'
export const NOT_ON_LIST = 'I do not see that one on the list. Tell me its name, or press Why this one? beside it.'
export const NO_LEADS_YET = 'I have no companies to talk about yet. Tell me who you want to reach and I will start looking.'
export const UNCONFIRMED_START = 'I could not confirm that the search started. Check Leads before starting another one.'
export const SEND_UNCERTAIN = 'Your mailbox did not confirm the send. Check your Sent folder before trying again.'
export const NO_MAILBOX = 'No mailbox is connected, so I cannot send it for you. You can connect one in Settings, or copy the email from Outreach and send it yourself.'
export const SEND_FAILED = 'I could not send it. Open it on Outreach to see why.'
export const DRAFT_FAILED = 'I could not write that email just now. Try again in a moment.'

// What the conversation says when a message could not be read (POST /api/talk's error codes).
export function talkTrouble(code: unknown): string {
  if (code === 'spend_limit') return 'Your AI spend limit for today or this month is reached, so I cannot read messages until it resets. Nothing was charged for this one.'
  if (code === 'accounting_pending') return 'The cost of an earlier request is still being recorded, so I am paused for a few minutes. Try again shortly.'
  if (code === 'rate_limited') return 'That is a lot of messages in a short time. Wait a few minutes and try again.'
  if (code === 'unreadable') return 'I did not catch that. Could you say it another way?'
  if (code === 'spend_refused') return 'I cannot read messages right now, and nothing was charged for this one. Try again in a few minutes.'
  if (code === 'no_model') return 'No AI model is connected for this workspace, so I cannot read messages yet. Settings shows how to connect one.'
  if (code === 'forbidden') return 'Your role in this workspace cannot ask me to search or write. The workspace owner can change your role.'
  return 'I cannot read messages right now. Try again in a moment.'
}

// A model reading of "send it" that the page does not act on alone (lib/talk/send-gate.ts): the draft is shown again.
export const confirmSend = (to: string) => `To send this email to ${to}, press Send it below. I send nothing until you do.`
// A search start the search route refused: its reason and next step are shown under the message box.
export const NOT_STARTED = 'That search did not start. The reason is under the message box.'
// A change asked for while this conversation's search still runs: one search runs at a time, so it starts when this one ends.
export const queued = (query: string) => `One search runs at a time. I will look for this as soon as the current one ends: ${sentence(query)}`
export const searching = (query: string) => `I am looking for: ${sentence(query)} Companies that fit will show up here as I find them.`

export function companiesFound(total: number, more: boolean, places: string[]): string {
  const n = total.toLocaleString('en')
  const fit = `${more ? 'More than ' : ''}${n} ${total === 1 ? 'company fits' : 'companies fit'}${places.length ? ` in ${places.join('; ')}` : ''}`
  return `${fit}. Here are the first ones, from public business listings. I have not checked their contacts yet, and I am still researching which ones have a reason to hear from you now.`
}

export const leadsFound = (first: boolean, n: number) => first
  ? (n === 1 ? 'I found a company with a reason to reach out:' : 'I found companies with a reason to reach out:')
  : (n === 1 ? 'Another one:' : 'More companies with a reason to reach out:')

export const MORE_ON_LEADS = 'There are more on Leads.'

export function searchEnded(status: string, found: number): string {
  if (status === 'failed') return 'The search stopped before it finished. Leads shows what happened, or tell me to try again.'
  return found > 0
    ? 'That is everything for this search. Ask me why one fits, ask me to write to one, or tell me what to change.'
    : 'The search finished without a company I could back with a source. Tell me what to change, or see what was checked on Leads.'
}

// "Why this one?": the lead's stored reason, the page it came from and what that page says, its date and its contact, each
// one said as missing when it is.
export function explainLead(l: TalkLead): string {
  const parts = [`${l.company}: ${l.why ? sentence(l.why) : 'I could not put its reason in plain words. Leads shows the source.'}`]
  if (l.quote && l.source) parts.push(`${l.source.host} says: \u201c${l.quote}\u201d`)
  else if (l.source) parts.push(`The source is ${l.source.host}.`)
  else parts.push('I have no source page for it.')
  parts.push(capital(sentence(l.date)))
  parts.push(l.contact ? `Contact: ${sentence(l.contact)}` : 'I have not found a contact for it yet.')
  return parts.join(' ')
}

export const draftShown = (to: string) => `Here is a draft to ${to}. Say \u201csend it\u201d when it reads right, or change the words on Outreach first.`
export const alreadyDrafted = (to: string) => `You already have a draft to ${to}. Here it is. Say \u201csend it\u201d when it reads right.`
export const sentTo = (to: string) => `Sent to ${to}.`
export const cannotDraft = (l: TalkLead, reason: string) => `I cannot write to ${l.company} yet. ${sentence(reason)}`
export const draftChanged = (to: string) => `The words of the email to ${to} changed since I showed it. Here is the current version. Say \u201csend it\u201d when it reads right.`
export const LOST_SEARCH = 'I lost track of that search. Leads lists every search you started.'
// Leads kept for a closer look are not listed here; the conversation says how many there are, never hides that they exist.
export const toCheck = (n: number) => n === 1 ? 'Leads also has 1 company that needs a closer look before you reach out.' : `Leads also has ${n} companies that need a closer look before you reach out.`
export const START_FROM_SITE = 'Start from your website instead'

// #2591 row 4 (voice): the microphone button and why listening stopped. 'aborted' is the person's own stop: nothing to say.
export const VOICE_START = 'Speak your message'
export const VOICE_STOP = 'Stop listening'
export const VOICE_LISTENING = 'Listening. Speak now; your words appear in the box when you pause.'
export const VOICE_NOTE = 'Your browser turns what you say into words in the box. Nothing is sent until you press Send.'
const VOICE_TROUBLE: Record<string, string> = {
  'not-allowed': 'The microphone is blocked for this site. Allow it in your browser, or type your message.',
  'service-not-allowed': 'The microphone is blocked for this site. Allow it in your browser, or type your message.',
  'no-speech': 'I did not hear anything. Press the microphone and speak again, or type your message.',
  'audio-capture': 'No microphone was found. Type your message instead.',
  network: 'Your browser could not reach its speech service. Type your message instead.',
  aborted: '',
}
export const voiceTrouble = (code: string): string => VOICE_TROUBLE[code] ?? 'Listening stopped. Press the microphone to try again, or type your message.'
