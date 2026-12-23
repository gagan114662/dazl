// The buying signs suggested to a seller must be things a search can find. The model names where each one is published;
// a sign with no public source (something seen on site, a private need, a season) is dropped, never shown.
export const SIGNAL_SOURCES = ['job_post', 'news', 'permit_or_licence', 'registry_filing', 'tender', 'public_review', 'company_website', 'event_listing'] as const

export const SIGNAL_SHAPE = `{"event": string, "found_in": "${SIGNAL_SOURCES.join('|')}|none"}`
export const SIGNAL_RULE = 'A signal is one specific event that leaves a dated public record anyone can open today, and found_in says where. Never use something a person must visit to see, a private need or plan, a season, or a general kind of request: those are "none" and must be left out. Use [] if no signal qualifies.'

const known = new Set<string>(SIGNAL_SOURCES)
/** A model draft with its signals as plain text, keeping only those published somewhere. Plain-text signals pass as they are. */
export function withPublicSignals(draft: unknown): unknown {
  if (!draft || typeof draft !== 'object' || !Array.isArray((draft as { signals?: unknown }).signals)) return draft
  const signals = (draft as { signals: unknown[] }).signals.flatMap(s => {
    if (!s || typeof s !== 'object') return [s]
    const { event, found_in } = s as { event?: unknown; found_in?: unknown }
    return typeof event === 'string' && typeof found_in === 'string' && known.has(found_in) ? [event] : []
  })
  return { ...draft, signals }
}
