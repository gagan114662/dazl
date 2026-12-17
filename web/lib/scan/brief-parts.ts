// The reviewed brief ends with optional signal and exclusion lists. Give the model the
// complete brief, but derive positive buyer attributes only from the actual audience.
export const SKIP_LABEL = 'Skip: '
export const SIGNAL_LABEL = 'Signs to look for: '

// The planner needs the entire brief. Positive job searches need the signals
// as well as the audience, but never the roles listed under Skip.
export function beforeSkip(brief: string): string {
  return brief.split('. ' + SKIP_LABEL, 1)[0]
}
