// The discovery writer records index provenance in timing_note. date_status alone
// also covers structured postings and legacy dates, so it cannot identify index dates.
const INDEX_DATE_NOTE = 'The page prints no date. This is the day the search index dates the page.'

export function hasDiscoveryEventDate(lead: { event_date?: string | null; timing_note?: string | null }): boolean {
  return !!lead.event_date && lead.timing_note !== INDEX_DATE_NOTE
}

// An index day gives no evidence that the event itself falls in a requested window.
export function eventDateForWindow(lead: { source_kind?: string | null; event_date?: string | null; timing_note?: string | null }): string | null {
  return lead.source_kind === 'discover' && !hasDiscoveryEventDate(lead) ? null : lead.event_date ?? null
}
