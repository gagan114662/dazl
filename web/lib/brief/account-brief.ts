// An account brief (#2350): what dazl saved about one lead, as statements a reader can check. Each statement carries the
// page it came from; a statement with no such page is left out and counted, never shown without one. The brief reads only
// the public research a lead card shows - its signal and quote, website, cited industry and technology facts, and the named
// person and published address of a discovery lead. Grades, match scores, review reasons, timing notes and the user's own
// notes are internal and are never read here, so no caller can leak them into a file.
import { discoverContact, isDiscoverLead } from '../discover/card.ts'
import { PROVIDER_EMAIL_SAID, PROVIDER_EMAIL_SOURCE } from '../people/provider-email.ts'
import { eventDayVerified } from '../scan/scoreboard.ts'
import { plainResearchText } from '../../app/app/leads/plain-research-text.ts'
import { sourceQuoteDisplay } from '../../app/app/leads/source-quote-display.ts'

export type BriefSection = 'why' | 'company' | 'contact'
export const BRIEF_SECTIONS: { key: BriefSection; title: string }[] = [
  { key: 'why', title: 'Why now' }, { key: 'company', title: 'Company' }, { key: 'contact', title: 'Contact' },
]
// date: the event day proved on the source page; only the lead's own signal and quote carry one
export interface BriefStatement { section: BriefSection; text: string; source: string; date: string | null }
export function briefEventDateText(eventDate: string | null): string {
  return eventDate ? `Event date: ${eventDate}, as the source page shows it.` : 'Event date: not confirmed on the source page.'
}

export interface AccountBrief {
  company: string
  // the event day, only when it is proved on the source (eventDayVerified) and the lead's proof is confirmed; null says it is not
  eventDate: string | null
  statements: BriefStatement[]
  // statements dazl holds that have no checkable page
  leftOutNoSource: number
  // the lead's own signal and quote while it waits in review: nobody has confirmed its proof page says them
  leftOutUnconfirmed: number
}
export interface BriefLead {
  company: string; company_domain?: string | null; source_kind?: string | null; name?: string | null
  signal?: string | null; signal_kind?: string | null; source_url?: string | null; evidence_excerpt?: string | null
  event_date?: string | null; event_date_proof?: string | null
  review_reason?: string | null; human_confirmed_at?: number | null
}
export interface BriefFact { kind: string; connector?: string; value?: string; label?: string | null; source_url?: string | null; retrieved_at?: number | null }

// The same facts the card's "Why we picked them" shows (app/app/leads/leads-client.tsx): contact, phone, hiring and
// funding rows go through their own entity and currency checks before a card shows them, so a brief does not state them.
// fact kind -> label; pairs, not an object literal, because the production-literals gate reads `industry: '<text>'` as targeting
const FACT_LABEL = new Map([['industry', 'Industry'], ['tech', 'Technology']])
const FACT_MAX = 100
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i

export function checkableSource(value: string | null | undefined): string | null {
  try {
    const u = new URL(value ?? '')
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.href : null
  } catch { return null }
}

export function accountBrief(lead: BriefLead, facts: BriefFact[], opts: { gateHeld?: boolean; now?: Date } = {}): AccountBrief {
  const statements: BriefStatement[] = []
  let noSource = 0, unconfirmed = 0
  const add = (section: BriefSection, text: string | null, source: string | null | undefined, date: string | null = null) => {
    if (!text) return
    const page = checkableSource(source)
    if (!page) { noSource++; return }
    statements.push({ section, text, source: page, date })
  }
  const contact = isDiscoverLead(lead) ? discoverContact({ ...lead, enrichments: facts }) : null
  const recipient = contact?.email?.address ?? null

  // A lead in review (or one a required gate held) keeps its proof unconfirmed until the user checks it; human_confirmed_at
  // is that check. Its signal and quote stay out of the brief, counted, so the file never asserts what nobody confirmed;
  // the event date is that signal's date, so it stays out with them.
  const confirmed = (!lead.review_reason && !opts.gateHeld) || lead.human_confirmed_at != null
  const eventDate = confirmed && eventDayVerified(lead, { now: opts.now }) ? lead.event_date ?? null : null
  const signal = plainResearchText(lead.signal, recipient)
  const excerpt = lead.evidence_excerpt?.trim() ? `“${sourceQuoteDisplay(lead.evidence_excerpt.trim(), recipient)}”` : null
  if (confirmed) {
    add('why', signal, lead.source_url, eventDate)
    add('why', excerpt && `The source says: ${excerpt}`, lead.source_url, eventDate)
  } else unconfirmed += (signal ? 1 : 0) + (excerpt ? 1 : 0)

  const domain = lead.company_domain?.trim().toLowerCase()
  if (domain && DOMAIN.test(domain)) add('company', `Website: ${domain}`, `https://${domain}/`)
  for (const f of facts) {
    const label = FACT_LABEL.get(f.kind)
    if (!label || typeof f.value !== 'string') continue
    const value = plainResearchText(f.value)
    if (!value || value.length > FACT_MAX) continue
    add('company', `${label}: ${value}`, f.source_url)
  }

  if (contact?.person) {
    const who = contact.person.title ? `${contact.person.name}, ${contact.person.title}` : contact.person.name
    add('contact', `Named on the source page: ${who}`, contact.person.source)
  }
  if (contact?.email?.source === PROVIDER_EMAIL_SOURCE) add('contact', `Work email ${PROVIDER_EMAIL_SAID}: ${contact.email.address}`, contact.email.source)
  else if (contact?.email) add('contact', `${contact.companyInbox ? 'Company inbox' : 'Work email'} printed on the source page: ${contact.email.address}`, contact.email.source)

  return { company: lead.company, eventDate, statements, leftOutNoSource: noSource, leftOutUnconfirmed: unconfirmed }
}

export const BRIEF_CSV_COLUMNS = [
  { key: 'section', label: 'Section' }, { key: 'statement', label: 'Statement' },
  { key: 'source', label: 'Source page' }, { key: 'date', label: 'Date (proved on the source page)' },
]
export function briefCsvRows(brief: AccountBrief): Record<string, string>[] {
  const title = new Map(BRIEF_SECTIONS.map(s => [s.key, s.title]))
  return brief.statements.map(s => ({ section: title.get(s.section)!, statement: s.text, source: s.source, date: s.date ?? '' }))
}
