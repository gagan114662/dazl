// The reviewed brief ends with optional signal and exclusion lists. Give the model the
// complete brief, but derive positive buyer attributes only from the actual audience.
export const SKIP_LABEL = 'Skip: '
export const SIGNAL_LABEL = 'Signs to look for: '
export function positiveBrief(brief: string): string {
  const audience = brief.split('. ' + SKIP_LABEL, 1)[0]
  return audience.split('. ' + SIGNAL_LABEL, 1)[0]
}
