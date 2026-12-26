'use client'
// The Leads list uses one compact row per lead (owner decision 2026-12-12: lists, not cards). A long hold reason stays on its row's one line, whole on hover.
// A row has no action buttons: clicking it (or Enter on
// the company) opens the lead beside the list, where its proof and every action live. A row can be ticked (#1038); the
// bar for ticked rows is leads-bulk-bar.tsx, which runs the same single-lead requests as the panel. Sortable by fit and date; the
// choice survives reloads via leads-table-sort.ts. On a phone only the company and person columns show.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../ui/icons'
import InfoTip from '../ui/info-tip'
import { allProspects, contactFilters, filterProspects, type ListFilters } from './leads-table-filter.ts'
import { useSearchView } from './search-view'
import { discoverHeat, discoverHeatRank, discoverRequestReply } from '@/lib/discover/card'
import { LeadHeatBadge } from './lead-heat-badge'
import { LookalikeInline, type LookalikeFit } from './lookalike-fit'
import { leadCardSummary } from '@/lib/scan/lead-card'
import { leadPerson } from '@/lib/people/lead-person'
import { identityOf } from '@/lib/scan/opportunity'
import { contactTotals, type ResultContactLead } from './result-contacts'
import { readLeadsSort, writeLeadsSort, sortLeads, type LeadsSort, type LeadsSortKey } from './leads-table-sort.ts'
import { BULK_MAX, NO_BULK_VIEW, afterBulk, rowResultText, toggle, prune, selectAll, type BulkActions, type BulkView } from './leads-bulk.ts'
import { LeadsBulkBar } from './leads-bulk-bar'
import { REJECT_PRESETS, presetsFor } from './reject-reasons.ts'
import { sourceQuoteDisplay } from './source-quote-display'

type TableLead = Parameters<typeof leadCardSummary>[0] & ResultContactLead & { lookalike_fit?: LookalikeFit | null }

type LeadTab = 'review' | 'approved' | 'rejected' | 'research'

export default function LeadsTable({ leads, jobId, tab, icpWho, drafted, approved, openId, onOpen, onVisibleIds, researchIds, bulk }: {
  leads: TableLead[]
  jobId?: string | null
  tab: LeadTab
  icpWho: string
  // #2611: leads with only an unapproved draft (null when this scan's emails could not be read), and leads whose email
  // was approved in Outreach. Only the second read Approved.
  drafted: Set<string> | null | undefined
  approved: Record<string, unknown>
  openId?: string | null
  onOpen?: (leadId: string | null) => void
  onVisibleIds?: (ids: string[]) => void
  researchIds?: ReadonlySet<string>
  bulk?: BulkActions
}) {
  const [sort, setSort] = useState<LeadsSort>(() => readLeadsSort())
  const choose = (key: LeadsSortKey) => {
    const next: LeadsSort = sort.key === key ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' }
    setSort(next)
    writeLeadsSort(next)
  }
  // Keep the query in memory, local to this search and tab. Opening a panel
  // or checking another tab should leave the current review exactly as it was.
  const [view, setView] = useState<{ jobId?: string | null; tabs: Partial<Record<LeadTab, ListFilters>> }>({ tabs: {} })
  const tabs = view.jobId === jobId ? view.tabs : {}
  const filters = tabs[tab] ?? allProspects
  const active = !!filters.query.trim() || filters.channel !== 'all'
  const search = useRef<HTMLInputElement>(null)
  const { totals, ordered } = useMemo(() => {
    const browsing = tab === 'research' ? new Set(leads.map(l => l.id)) : researchIds
    const totals = contactTotals(leads, browsing)
    const ordered = sortLeads(leads, sort.key, sort.dir).sort((a,b) => discoverHeatRank(a) - discoverHeatRank(b)).map(l => {
      const c = leadCardSummary(l, icpWho)
      const person = leadPerson(l.enrichments, icpWho, undefined, identityOf({ id: l.id, contact: l.contact }, l.enrichments ?? []))
      return { l, c, person, contact: totals.byLead.get(l.id), research: browsing?.has(l.id) }
    })
    return { totals, ordered }
  }, [leads, sort, icpWho, tab, researchIds])
  const { rows, counts } = filterProspects(ordered, filters)
  const change = (next: ListFilters) => {
    if (openId && !filterProspects(ordered, next).rows.some(({ l }) => l.id === openId)) onOpen?.(null)
    setView({ jobId, tabs: { ...tabs, [tab]: next } })
  }

  // The parent may supply a fresh leads array every render. Notify it only
  // when the ordered lead IDs or their search/tab actually change.
  const scope = jobId + '/' + tab
  // Ticked rows (#1038), kept per search and tab. Only rows still in the list count, so a lead that was approved,
  // rejected or filtered away is never acted on unseen.
  const selectable = !!bulk && (tab === 'review' || tab === 'approved' || tab === 'research')
  const [bulkViews, setBulkViews] = useState<Record<string, BulkView>>({})
  const mine = bulkViews[scope] ?? NO_BULK_VIEW
  const rowIds = rows.map(({ l }) => l.id)
  const picked = selectable ? prune(mine.picked, rowIds) : []
  const pick = (ids: string[]) => setBulkViews(views => ({ ...views, [scope]: { ...(views[scope] ?? NO_BULK_VIEW), picked: ids } }))
  const full = picked.length >= BULK_MAX
  const allPicked = picked.length > 0 && picked.length === Math.min(rowIds.length, BULK_MAX)
  const last = useRef<{ scope: string; ids: string[] } | null>(null)
  useEffect(() => {
    if (!onVisibleIds) { last.current = null; return }
    const previous = last.current
    if (previous?.scope === scope && previous.ids.length === rows.length &&
        rows.every(({ l }, i) => l.id === previous.ids[i])) return
    const ids = rows.map(({ l }) => l.id)
    last.current = { scope, ids }
    onVisibleIds(ids)
  }, [rows, scope, onVisibleIds])

  const buyers = tab === 'research' ? [] : leads.filter(l => !researchIds?.has(l.id) && !l.quarantined_at && !l.review_reason && l.company)
  useSearchView(jobId, buyers.some(l => discoverHeat(l) !== null) ? 'ready' : buyers.length ? 'shown' : null)
  const arrow = (key: LeadsSortKey) => sort.key === key ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ''
  const order = (key: LeadsSortKey) => sort.key === key ? (sort.dir === 'desc' ? 'descending' : 'ascending') : undefined
  const quiet = 'text-xs text-[var(--ink-3)]'
  return (
    <>
      <div className="result-summary">
        <div>
          <p className="result-counts" data-testid="result-counts" role="status" aria-atomic="true">
            <span><strong>{totals.companies}</strong> {totals.companies === 1 ? 'company' : 'companies'}</span>
            <span><strong>{totals.emails}</strong> sourced {totals.emails === 1 ? 'email' : 'emails'}</span>
            <span><strong>{totals.lines}</strong> {totals.lines === 1 ? 'main line' : 'main lines'}{totals.lines > 0 && <InfoTip label="Calling and texting consent">Before calling or texting a U.S. or Canadian number, check consent and do-not-call rules.</InfoTip>}</span>
          </p>
          <span className="result-shown" role="status" aria-atomic="true">
            {active && <>Showing {rows.length} of {leads.length} <button type="button" onClick={() => { change(allProspects); search.current?.focus() }}>Clear filters</button></>}
          </span>
        </div>
        <div className="result-tools">
          <div className="result-search">
            <Icon name="search" />
            <input ref={search} type="search" aria-label="Search this list" placeholder="Search this list" aria-controls="result-table"
              autoComplete="off" spellCheck={false} value={filters.query}
              onChange={e => change({ ...filters, query: e.target.value })} />
            {filters.query && <button type="button" aria-label="Clear list search"
              onClick={() => { change({ ...filters, query: '' }); search.current?.focus() }}><Icon name="x" /></button>}
          </div>
          <div className="result-channels" role="group" aria-label="Filter by contact">
            {contactFilters.map(([key, label]) => (
              <button type="button" key={key} className="contact-filter" aria-pressed={filters.channel === key}
                aria-controls="result-table"
                onClick={() => change({ ...filters, channel: filters.channel === key ? 'all' : key })}>
                {label} <span>{counts[key]}<span className="sr-only">{counts[key] === 1 ? ' lead' : ' leads'}</span></span>
              </button>
            ))}
          </div>
        </div>
      </div>
      {selectable && <LeadsBulkBar scope={scope} actions={tab === 'research' ? { reject: bulk.reject } : bulk} note={mine.note}
        reasons={tab === 'research' ? REJECT_PRESETS.filter(p => picked.every(id => { const lead = leads.find(l => l.id === id); return lead && presetsFor(lead).some(option => option.code === p.code) })) : undefined}
        chosen={picked}
        onClear={() => pick([])}
        onDone={(done, results, note) => setBulkViews(views => afterBulk(views, done, results, note))} />}
      <div id="result-table" className="overflow-x-auto">
      {/* Fixed column widths: the long cells (signal, email) shorten with an ellipsis and the status is never pushed off the edge. */}
      <table data-testid="leads-table" aria-label="Leads" className="lead-rows w-full text-sm table-fixed">
        <colgroup>
          {selectable && <col className="w-11" />}<col className="w-[20%]" /><col className="w-[17%]" /><col className="max-sm:hidden" /><col className="w-12 max-sm:hidden" /><col className="w-[23%] max-sm:hidden" /><col className="w-40 max-sm:hidden" />
        </colgroup>
        <thead>
          <tr className="text-left text-xs text-[var(--ink-3)] border-b border-[var(--line)]">
            {selectable && <th className="lead-pick-cell"><label className="lead-pick">
              <input type="checkbox" data-testid="select-all" checked={allPicked} ref={el => { if (el) el.indeterminate = picked.length > 0 && !allPicked }}
                aria-label={rowIds.length > BULK_MAX ? `Select the first ${BULK_MAX} leads in this list` : 'Select all leads in this list'}
                disabled={rowIds.length === 0} onChange={() => pick(allPicked ? [] : selectAll(rowIds))} />
            </label></th>}
            <th className="px-3 font-medium">Company</th>
            <th className="px-3 font-medium">Person<span className="sm:hidden"> or contact</span></th>
            <th className="px-3 font-medium max-sm:hidden" aria-sort={order('date')}>Signal <button type="button" data-testid="sort-date" aria-label="Sort by signal date" onClick={() => choose('date')} className="font-normal underline decoration-dotted">date{arrow('date')}</button></th>
            <th className="lead-fit px-3 font-medium max-sm:hidden" aria-sort={order('fit')}><button type="button" data-testid="sort-fit" aria-label="Sort by fit" onClick={() => choose('fit')}>Fit{arrow('fit')}</button></th>
            <th className="px-3 font-medium max-sm:hidden">Email or phone</th>
            <th className="px-3 font-medium max-sm:hidden">Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ l, c, contact, person, research }) => {
            const ticked = picked.includes(l.id), result = selectable ? mine.results[l.id] : undefined
            const outcome = result?.kind === 'reject' && result.ok && !l.quarantined_at ? undefined : result
            const value = contact?.email || contact?.lines[0]?.number
            const channel = value && <span className="result-contact" data-testid="result-contact"
              title={value + (contact?.email ? ' · Published email' : ' · Company main line') + ' · Open for source'}>
              <span className="sr-only">{contact?.email ? 'Published email ' : 'Company main line '}</span><bdi>{value}</bdi>
            </span>
            const open = openId === l.id
            return [
              <tr key={l.id} data-testid="leads-row" data-lead-id={l.id} aria-selected={open} onClick={() => onOpen?.(l.id)} className={open ? 'is-open' : undefined}>
                {selectable && <td className="lead-pick-cell" onClick={e => e.stopPropagation()}><label className="lead-pick" onClick={e => e.stopPropagation()}>
                  <input type="checkbox" data-testid="select-lead" aria-label={`Select ${c.company}`} checked={ticked}
                    disabled={!ticked && full} title={!ticked && full ? `Up to ${BULK_MAX} leads at a time` : undefined}
                    onChange={() => pick(toggle(picked, l.id))} />
                </label></td>}
                <td className="px-3 font-medium truncate"><button type="button" data-testid="open-lead" className="lead-open" title={c.company} onClick={e => { e.stopPropagation(); onOpen?.(l.id) }}>{c.company}</button></td>
                <td className="px-3 truncate">
                  {channel && <span className="sm:hidden">{channel}</span>}
                  <span className={channel ? 'max-sm:hidden' : undefined}>
                  {!research && l.lookalike_fit && <span className="sm:hidden"><LookalikeInline fit={l.lookalike_fit} /></span>}
                  {person
                    ? <>{person.name}{person.title ? <span className={quiet}>{' · '}{person.title}</span> : null}</>
                    : discoverRequestReply(l) ? <span className="text-[var(--ink-2)]" data-testid="request-reply-cell">Asked publicly · reply on the post</span>
                    : <span className="text-[var(--ink-3)]">No buyer named yet</span>}
                  </span>
                </td>
                <td className="px-3 truncate max-sm:hidden" title={[sourceQuoteDisplay(l.signal, contact?.email), c.date].filter(Boolean).join(' · ')}>{!research && <LookalikeInline fit={l.lookalike_fit} />}{sourceQuoteDisplay(l.signal, contact?.email)}{c.date ? <span className={quiet}>{' · '}{c.date}</span> : null}</td>
                <td className="lead-fit px-3 max-sm:hidden">{l.fit ?? '—'}</td>
                <td className="px-3 truncate max-sm:hidden">{channel || (!research && c.contactStatus ? <span className={quiet} data-testid="contact-status" title={c.contactStatus.text}>{c.contactStatus.text}</span> : <span className="text-[var(--ink-3)]">—</span>)}</td>
                {/* the row's one pill: ready to contact (or why not yet); a decision already made is plain grey words */}
                <td className="px-3 whitespace-nowrap max-sm:hidden">
                  {l.quarantined_at ? <span className={quiet}>Rejected</span>
                    : research ? <span className={quiet} data-testid="research-only-status">Research only</span>
                    : approved[l.id] ? <span className={quiet}>Approved</span>
                    : drafted?.has(l.id) ? <span className={quiet}>Draft written</span>
                    : drafted == null ? <span className={quiet}>couldn&apos;t load</span>
                    : <LeadHeatBadge lead={l} />}
                </td>
              </tr>,
              // What a bulk action did to this lead, on a line of its own: never cut short, and shown at every width.
              outcome && <tr key={l.id + ':result'} className="lead-row-note" data-testid="bulk-row-result" data-state={outcome.ok ? 'ok' : outcome.state ?? 'failed'}><td colSpan={7}><span className="sr-only">{c.company}: </span>{rowResultText(outcome)}</td></tr>,
            ]
          })}
        </tbody>
      </table>
      {rows.length === 0 && <p role="status" className="py-6 text-center text-sm text-[var(--ink-2)]">
        {active ? 'No matching leads. Try a different name, email or phone, or clear the filters.' : 'No leads in this view.'}
      </p>}
      </div>
    </>
  )
}
