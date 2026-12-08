// The discovery writer records index provenance in timing_note. date_status alone
// also covers structured postings and legacy dates, so it cannot identify index dates.
const INDEX_DATE_NOTE = 'The page prints no date. This is the day the search index dates the page.'

export function hasDiscoveryEventDate(lead: { event_date?: string | null; timing_note?: string | null }): boolean {
  return !!lead.event_date && lead.timing_note !== INDEX_DATE_NOTE
}

// GetFoolish/dazl-qa#41: the day the proof page prints as its own publication day (lib/discover/published-line.ts). It is kept in
// timing_note, apart from event_date: the source was published that day, and the day of the event itself is not known.
export const sourcePublishedNote = (day: string): string => `source_published: the proof page prints ${day} as the day it was published. It does not state the day of the event.`
export function sourcePublishedDay(note: string | null | undefined): string | null {
  return /^source_published: the proof page prints (\d{4}-\d{2}-\d{2}) /.exec(note ?? '')?.[1] ?? null
}
// The day a discovery lead's timing is judged by. Its event date when the page gave one (never the search index's). With no event
// date, the source's printed publication day, and only once a person has checked the source and confirmed the lead: on its own that
// day makes nothing ready.
export function discoverTimingDay(lead: { event_date?: string | null; timing_note?: string | null; review_reason?: string | null; human_confirmed_from?: string | null }): string | null {
  if (lead.event_date) return hasDiscoveryEventDate(lead) ? lead.event_date : null
  return !lead.review_reason && lead.human_confirmed_from === 'source_review_required' ? sourcePublishedDay(lead.timing_note) : null
}
