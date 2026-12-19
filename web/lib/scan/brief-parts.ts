// The reviewed brief ends with optional signal and exclusion lists. Give the model the
// complete brief, but derive positive buyer attributes only from the actual audience.
export const SKIP_LABEL = 'Skip: '
export const SIGNAL_LABEL = 'Signs to look for: '

// The planner needs the entire brief. Positive job searches need the signals
// as well as the audience, but never the roles listed under Skip.
export function beforeSkip(brief: string): string {
  return brief.split('. ' + SKIP_LABEL, 1)[0]
}

// A first search has an explicit audience and separate reviewed filters. Keep
// those filters out of location/role extraction. Pass them as data to providers
// that cannot read the structured profile used by the built-in finder.
export function reviewedCriteria(origin: number | null | undefined, watch: string | null | undefined,
  profile: { signals: string[]; exclude: string[] } | null): string {
  if (origin !== 4 || watch || !profile) return ''
  const parts = []
  if (profile.signals.length) parts.push('\nREVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(profile.signals))
  if (profile.exclude.length) parts.push('\nREVIEWED EXCLUSIONS (never target these buyers or locations): ' + JSON.stringify(profile.exclude))
  return parts.join('')
}

// Keep the submitted brief unchanged for the planner, which gets the filters
// separately. Research and retrieval also need to see the reviewed choices.
export function researchBrief(brief: string, filters?: { signals: string[]; exclude: string[] }): string {
  if (!filters) return brief
  const [wanted, ...skip] = brief.split('. ' + SKIP_LABEL)
  const signals = filters.signals.length ? (wanted.includes('. ' + SIGNAL_LABEL) ? ', ' : '. ' + SIGNAL_LABEL) + filters.signals.join(', ') : ''
  return [wanted + signals, ...skip, ...filters.exclude].join('. ' + SKIP_LABEL)
}
