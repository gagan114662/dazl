// Ties Outreach emails to one scan, for the "N approved -> Review drafts" bar on Leads and the matching filter on
// Outreach. Pure and client-safe: it reads the existing GET /api/outreach and GET /api/leads responses and decides nothing
// the server enforces (drafting, approval and sending keep every server-side check).

export interface ScanMsg { lead_id: string; status: string }

export function forScan<T extends ScanMsg>(msgs: T[], leadIds: Iterable<string>): T[] {
  const ids = new Set(leadIds)
  return msgs.filter(m => ids.has(m.lead_id))
}

// This scan's emails that are not sent yet, by state: a draft still needs the user's approval in Outreach; an approved
// email already has it and waits only for its send. Sent, sending, uncertain or stopped ones are not counted.
export function scanCounts(msgs: ScanMsg[], leadIds: Iterable<string>): { drafts: number; approved: number } {
  const mine = forScan(msgs, leadIds)
  return { drafts: mine.filter(m => m.status === 'draft').length, approved: mine.filter(m => m.status === 'approved').length }
}

// #2611: which of a scan's leads have an email approved in Outreach (approved, then sending, sent or uncertain), and which
// only an unapproved draft. Writing or opening a draft never approves a lead; a skipped email is neither.
const APPROVED = new Set(['approved', 'sending', 'sent', 'uncertain'])
export function leadEmailStates(msgs: ScanMsg[], leadIds: Iterable<string>): { drafted: Set<string>; approved: Set<string> } {
  const mine = forScan(msgs, leadIds)
  const approved = new Set(mine.filter(m => APPROVED.has(m.status)).map(m => m.lead_id))
  return { drafted: new Set(mine.filter(m => m.status === 'draft' && !approved.has(m.lead_id)).map(m => m.lead_id)), approved }
}

// The Leads bar. Never calls a draft "approved", and never says an approved email needs another approval.
export function barCopy(c: { drafts: number; approved: number }): string | null {
  const parts: string[] = []
  if (c.drafts > 0) parts.push(`${c.drafts} draft${c.drafts === 1 ? '' : 's'} from this scan ${c.drafts === 1 ? 'is' : 'are'} waiting for your review in Outreach. Nothing is sent until you approve ${c.drafts === 1 ? 'it' : 'each one'} there.`)
  if (c.approved > 0) parts.push(`${c.approved} email${c.approved === 1 ? '' : 's'} from this scan ${c.approved === 1 ? 'is' : 'are'} approved and not sent yet.`)
  return parts.length ? parts.join(' ') : null
}

export const isJobId = (v: string | null): v is string => !!v && /^[a-f0-9]{24}$/.test(v)

// #1711: the list read for a page URL. GET /api/outreach returns the newest 200 emails; a link that names one email
// (?message_id) or one search (?job_id) passes that on, so the server adds an older email the link points at.
export function listUrl(search: string): string {
  const from = new URLSearchParams(search), ask = new URLSearchParams()
  for (const key of ['job_id', 'message_id']) { const v = from.get(key); if (isJobId(v)) ask.set(key, v) }
  const q = ask.toString()
  return q ? `/api/outreach?${q}` : '/api/outreach'
}
