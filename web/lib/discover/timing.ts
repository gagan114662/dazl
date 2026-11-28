// The discovery writer records index provenance in timing_note. date_status alone
// also covers structured postings and legacy dates, so it cannot identify index dates.
const INDEX_DATE_NOTE = 'The page prints no date. This is the day the search index dates the page.'

// Owner decision, 2026-11-28 (#1910): a job posting the run saw in its own search results, on a page that refuses to be read, is a
// lead a person may write to. Its day is still the search index's, and the card says the posting was not read. This note, and only
// this one, marks such a lead (lib/discover/check.ts proof_basis 'search_result'); every other index-dated lead stays held below.
export const LISTED_POSTING_NOTE = 'Seen in search results; the posting itself was not read. The date is the day the search index dates the posting.'
// An unread posting older than this by the index's day is not shown as dated: the request's own default window for a signal.
export const LISTED_POSTING_MAX_AGE_DAYS = 90

export function hasDiscoveryEventDate(lead: { event_date?: string | null; timing_note?: string | null }): boolean {
  return !!lead.event_date && lead.timing_note !== INDEX_DATE_NOTE
}
