'use client'
// The Leads list: one line per lead, never wrapping (owner decision 2026-12-12: lists, not cards). Company, person,
// signal with its date, fit, email status, and at most ONE small pill. A row has no buttons: clicking it (or Enter on
// the company) opens the lead beside the list, where its proof and every action live. Sortable by fit and date; the
// choice survives reloads via leads-table-sort.ts. On a phone only the company and person columns show.
import { useState } from 'react'
import { useSearchView } from './search-view'
import { discoverHeat, discoverHeatRank, discoverRequestReply } from '@/lib/discover/card'
import { LeadHeatBadge } from './lead-heat-badge'
import { LookalikeInline, type LookalikeFit } from './lookalike-fit'
import { leadCardSummary } from '@/lib/scan/lead-card'
import { leadPerson } from '@/lib/people/lead-person'
import { identityOf } from '@/lib/scan/opportunity'
import { contactTotals, type ResultContactLead } from './result-contacts'
import { readLeadsSort, writeLeadsSort, sortLeads, type LeadsSort, type LeadsSortKey } from './leads-table-sort.ts'

type TableLead = Parameters<typeof leadCardSummary>[0] & ResultContactLead & { lookalike_fit?: LookalikeFit | null }

export default function LeadsTable({ leads, jobId, tab, icpWho, drafted, approved, openId, onOpen }: {
  leads: TableLead[]
  jobId?: string | null
  tab: 'review' | 'approved' | 'rejected'
  icpWho: string
  drafted: Set<string> | null | undefined
  approved: Record<string, unknown>
  openId?: string | null
  onOpen?: (leadId: string | null) => void
}) {
  const [sort, setSort] = useState<LeadsSort>(() => readLeadsSort())
  const choose = (key: LeadsSortKey) => {
    const next: LeadsSort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }
    setSort(next)
    writeLeadsSort(next)
  }
  // Count this tab before filtering. A published line never changes the verified
  // buyer total, and a new search never inherits a filter from an earlier job.
  const [filter, setFilter] = useState<string | null>(null)
  const scope = jobId + '/' + tab
  const withContact = filter === scope
  const totals = contactTotals(leads)
  const filtered = withContact ? leads.filter(l => totals.byLead.has(l.id)) : leads
  const rows = sortLeads(filtered, sort.key, sort.dir).sort((a,b) => discoverHeatRank(a) - discoverHeatRank(b))
  const buyers = rows.filter(l => !l.quarantined_at && !l.review_reason && l.company)
  useSearchView(jobId, buyers.some(l => discoverHeat(l) !== null) ? 'ready' : buyers.length ? 'shown' : null)
  const arrow = (key: LeadsSortKey) => sort.key === key ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ''
  const order = (key: LeadsSortKey) => sort.key === key ? (sort.dir === 'desc' ? 'descending' : 'ascending') : undefined
  const quiet = 'text-xs text-[var(--ink-3)]'
  return (
    <>
      <div className="result-summary">
        <p className="result-counts" data-testid="result-counts" role="status" aria-atomic="true">
          <span><strong>{totals.companies}</strong> {totals.companies === 1 ? 'company' : 'companies'}</span>
          <span><strong>{totals.emails}</strong> sourced {totals.emails === 1 ? 'email' : 'emails'}</span>
          <span><strong>{totals.lines}</strong> {totals.lines === 1 ? 'main line' : 'main lines'}</span>
        </p>
        <button type="button" className="contact-filter" aria-pressed={withContact} aria-controls="result-table"
          onClick={() => {
            if (!withContact && openId && !totals.byLead.has(openId)) onOpen?.(null)
            setFilter(withContact ? null : scope)
          }}>With contact</button>
      </div>
      {totals.lines > 0 && <p className="result-consent">Before calling or texting a U.S. or Canadian number, check consent and do-not-call rules.</p>}
      <div id="result-table" className="overflow-x-auto">
      {/* Fixed column widths: the long cells (signal, email) shorten with an ellipsis and the status is never pushed off the edge. */}
      <table data-testid="leads-table" aria-label="Leads" className="lead-rows w-full text-sm table-fixed">
        <colgroup>
          <col className="w-[20%]" /><col className="w-[17%]" /><col className="max-sm:hidden" /><col className="w-12 max-sm:hidden" /><col className="w-[23%] max-sm:hidden" /><col className="w-40 max-sm:hidden" />
        </colgroup>
        <thead>
          <tr className="text-left text-xs text-[var(--ink-3)] border-b border-[var(--line)]">
            <th className="px-3 font-medium">Company</th>
            <th className="px-3 font-medium">Person<span className="sm:hidden"> or contact</span></th>
            <th className="px-3 font-medium max-sm:hidden" aria-sort={order('date')}>Signal <button type="button" data-testid="sort-date" aria-label="Sort by signal date" onClick={() => choose('date')} className="font-normal underline decoration-dotted">date{arrow('date')}</button></th>
            <th className="px-3 font-medium max-sm:hidden" aria-sort={order('fit')}><button type="button" data-testid="sort-fit" aria-label="Sort by fit" onClick={() => choose('fit')}>Fit{arrow('fit')}</button></th>
            <th className="px-3 font-medium max-sm:hidden">Email or phone</th>
            <th className="px-3 font-medium max-sm:hidden">Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(l => {
            const c = leadCardSummary(l, icpWho)
            const contact = totals.byLead.get(l.id)
            const value = contact?.email || contact?.lines[0]?.number
            const channel = value && <span className="result-contact" data-testid="result-contact"
              title={value + (contact?.email ? ' · Published email' : ' · Company main line') + ' · Open for source'}>
              <span className="sr-only">{contact?.email ? 'Published email ' : 'Company main line '}</span><bdi>{value}</bdi>
            </span>
            const person = leadPerson(l.enrichments, icpWho, undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))
            const open = openId === l.id
            return (
              <tr key={l.id} data-testid="leads-row" data-lead-id={l.id} aria-selected={open} onClick={() => onOpen?.(l.id)} className={open ? 'is-open' : undefined}>
                <td className="px-3 font-medium truncate"><button type="button" data-testid="open-lead" className="lead-open" title={c.company} onClick={e => { e.stopPropagation(); onOpen?.(l.id) }}>{c.company}</button></td>
                <td className="px-3 truncate">
                  {channel && <span className="sm:hidden">{channel}</span>}
                  <span className={channel ? 'max-sm:hidden' : undefined}>
                  {l.lookalike_fit && <span className="sm:hidden"><LookalikeInline fit={l.lookalike_fit} /></span>}
                  {person
                    ? <>{person.name}{person.title ? <span className={quiet}>{' · '}{person.title}</span> : null}</>
                    : discoverRequestReply(l) ? <span className="text-[var(--ink-2)]" data-testid="request-reply-cell">Asked publicly · reply on the post</span>
                    : <span className="text-[var(--ink-3)]">No buyer named yet</span>}
                  </span>
                </td>
                <td className="px-3 truncate max-sm:hidden" title={[l.signal, c.date].filter(Boolean).join(' · ')}><LookalikeInline fit={l.lookalike_fit} />{l.signal}{c.date ? <span className={quiet}>{' · '}{c.date}</span> : null}</td>
                <td className="px-3 max-sm:hidden">{l.fit ?? '—'}</td>
                <td className="px-3 truncate max-sm:hidden">{channel || (c.contactStatus ? <span className={quiet} data-testid="contact-status" title={c.contactStatus.text}>{c.contactStatus.text}</span> : <span className="text-[var(--ink-3)]">—</span>)}</td>
                {/* the row's one pill: ready to contact (or why not yet); a decision already made is plain grey words */}
                <td className="px-3 whitespace-nowrap max-sm:hidden">
                  {l.quarantined_at ? <span className={quiet}>Rejected</span>
                    : approved[l.id] || drafted?.has(l.id) ? <span className={quiet}>Approved</span>
                    : drafted == null ? <span className={quiet}>couldn&apos;t load</span>
                    : <LeadHeatBadge lead={l} />}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      {rows.length === 0 && <p role="status" className="py-6 text-center text-sm text-[var(--ink-2)]">{withContact
        ? 'No published emails or main lines in this tab. Turn off With contact to see all leads.' : 'No leads in this view.'}</p>}
      </div>
    </>
  )
}
