'use client'
// The Leads list: one line per lead, never wrapping (owner decision 2026-12-12: lists, not cards). Company, person,
// signal with its date, fit, email status, and at most ONE small pill. A row has no buttons: clicking it (or Enter on
// the company) opens the lead beside the list, where its proof and every action live. Sortable by fit and date; the
// choice survives reloads via leads-table-sort.ts. On a phone only the company and person columns show.
import { useState } from 'react'
import { DISCOVER_STATE_LABEL, LIKELY_READY_LABEL, discoverHeat, discoverHeatRank, discoverLikelyReady, discoverRequestReply, discoverRoleUnconfirmed, discoverState, notBuyerLabel } from '@/lib/discover/card'
import { LeadHeatBadge } from './lead-heat-badge'
import { leadCardSummary } from '@/lib/scan/lead-card'
import { leadPerson } from '@/lib/people/lead-person'
import { identityOf } from '@/lib/scan/opportunity'
import { readLeadsSort, writeLeadsSort, sortLeads, type LeadsSort, type LeadsSortKey } from './leads-table-sort.ts'

type TableLead = Parameters<typeof leadCardSummary>[0] & { id: string }

// The status cell's full words, for its tooltip: a pill longer than the column shortens with an ellipsis, never silently.
// A lead with no pill says its state in plain grey words (the same words every page uses), so the cell is never blank.
function statusWords(l: TableLead): string {
  if (l.quarantined_at) return 'Rejected'
  if (discoverHeat(l)) return discoverHeat(l) === 'HOT' ? 'HOT' : 'Ready to contact'
  if (discoverRoleUnconfirmed(l)) return notBuyerLabel(l)
  if (discoverLikelyReady(l)) return LIKELY_READY_LABEL
  return DISCOVER_STATE_LABEL[discoverState(l)]
}

export default function LeadsTable({ leads, icpWho, drafted, approved, openId, onOpen }: {
  leads: TableLead[]
  icpWho: string
  drafted: Set<string> | null | undefined
  approved: Record<string, unknown>
  openId?: string | null
  onOpen?: (leadId: string) => void
}) {
  const [sort, setSort] = useState<LeadsSort>(() => readLeadsSort())
  const choose = (key: LeadsSortKey) => {
    const next: LeadsSort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }
    setSort(next)
    writeLeadsSort(next)
  }
  const rows = sortLeads(leads, sort.key, sort.dir).sort((a,b) => discoverHeatRank(a) - discoverHeatRank(b))
  const arrow = (key: LeadsSortKey) => sort.key === key ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ''
  const quiet = 'text-xs text-[var(--ink-3)]'
  return (
    <div className="overflow-x-auto">
      {/* Fixed column widths: the long cells (signal, email) shorten with an ellipsis and the status is never pushed off the edge.
          The status column is as wide as its longest usual pill (264px); a longer one shortens with an ellipsis inside the
          pill and keeps its full words in the tooltip, so it is never cut at the table's edge. */}
      <table data-testid="leads-table" className="lead-rows w-full text-sm table-fixed">
        <colgroup>
          <col className="w-[18%] max-sm:w-[45%]" /><col className="w-[19%] max-sm:w-[55%]" /><col className="max-sm:hidden" /><col className="w-12 max-sm:hidden" /><col className="w-[13%] max-sm:hidden" /><col className="w-[264px] max-sm:hidden" />
        </colgroup>
        <thead>
          <tr className="text-left text-xs text-[var(--ink-3)] border-b border-[var(--line)]">
            <th className="px-3 font-medium">Company</th>
            <th className="px-3 font-medium">Person</th>
            <th className="px-3 font-medium max-sm:hidden">Signal <button type="button" data-testid="sort-date" onClick={() => choose('date')} className="font-normal underline decoration-dotted">date{arrow('date')}</button></th>
            <th className="px-3 font-medium max-sm:hidden"><button type="button" data-testid="sort-fit" onClick={() => choose('fit')}>Fit{arrow('fit')}</button></th>
            <th className="px-3 font-medium max-sm:hidden">Email</th>
            <th className="px-3 font-medium max-sm:hidden">Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(l => {
            const c = leadCardSummary(l, icpWho)
            const person = leadPerson(l.enrichments, icpWho, undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))
            const open = openId === l.id
            return (
              <tr key={l.id} data-testid="leads-row" data-lead-id={l.id} aria-selected={open} onClick={() => onOpen?.(l.id)} className={open ? 'is-open' : undefined}>
                <td className="px-3 font-medium truncate"><button type="button" data-testid="open-lead" className="lead-open" onClick={e => { e.stopPropagation(); onOpen?.(l.id) }}>{c.company}</button></td>
                <td className="px-3 truncate">
                  {person
                    ? <>{person.name}{person.title ? <span className={quiet}>{' · '}{person.title}</span> : null}</>
                    : discoverRequestReply(l) ? <span className="text-[var(--ink-2)]" data-testid="request-reply-cell">Asked publicly · reply on the post</span>
                    : <span className="text-[var(--ink-3)]">No buyer named yet</span>}
                </td>
                <td className="px-3 truncate max-sm:hidden">{l.signal}{c.date ? <span className={quiet}>{' · '}{c.date}</span> : null}</td>
                <td className="px-3 max-sm:hidden">{l.fit ?? '—'}</td>
                <td className="px-3 truncate max-sm:hidden">{c.contactStatus ? <span className={quiet} data-testid="contact-status" title={c.contactStatus.text}>{c.contactStatus.text}</span> : <span className="text-[var(--ink-3)]">—</span>}</td>
                {/* the row's one pill: ready to contact (or why not yet); a decision already made is plain grey words */}
                <td className="lead-status px-3 whitespace-nowrap max-sm:hidden" data-testid="lead-status" title={statusWords(l)}>
                  {l.quarantined_at ? <span className={quiet}>Rejected</span>
                    : approved[l.id] || drafted?.has(l.id) ? <span className={quiet}>Approved</span>
                    : drafted == null ? <span className={quiet}>couldn&apos;t load</span>
                    : discoverHeat(l) || discoverRoleUnconfirmed(l) || discoverLikelyReady(l) ? <LeadHeatBadge lead={l} />
                    : <span className={quiet} data-testid="lead-status-words">{DISCOVER_STATE_LABEL[discoverState(l)]}</span>}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
