// Leave a small review window. The server accepts only times at or after the usual interval.
const REVIEW_SECONDS = 120

export function previewWatchTime(now: number, interval: number): number {
  return now + interval + REVIEW_SECONDS
}

export function reviewedWatchTime(now: number, interval: number, reviewed?: number): number | null {
  const normal = now + interval
  if (reviewed === undefined) return normal
  return Number.isSafeInteger(reviewed) && reviewed >= normal && reviewed <= previewWatchTime(now, interval) + 5 ? reviewed : null
}

type PlayUsage = { has_key: boolean; plan: 'free' | 'pro'; scan_limit: number | null; trial?: { cap?: number } | null }

export function playAllowance(usage: PlayUsage, mayUseTrial: boolean, dailyWatch: boolean): string {
  const countLimit = usage.scan_limit === null ? 'No monthly search-count limit.' : `Up to ${usage.scan_limit} workspace searches per month.`
  const daily = dailyWatch && usage.plan === 'free' ? ' Daily repeats skip a day if another search already started that UTC day.' : ''
  if (usage.has_key) return `Uses your connected provider and its billing. ${countLimit}${daily}`
  if (!mayUseTrial) return 'Requires an eligible connected provider. This play pauses without one.'
  const cap = usage.plan === 'free' && typeof usage.trial?.cap === 'number' ? ` (up to ${usage.trial.cap} trial searches)` : ''
  return `Uses the existing free trial allowance${cap} if eligible. Included Pro searches are for manual searches.${daily}`
}

export function playConfirmation(query: string, next: string, allowance: string, action: 'Resume' | 'Save'): string {
  return `${action} this repeating search?\n\n${query}\n\nNext run: ${next}\nAllowance: ${allowance}`
}

function readPlayUsage(value: unknown): PlayUsage | null {
  if (!value || typeof value !== 'object') return null
  const usage = value as Partial<PlayUsage>
  if ((usage.plan !== 'free' && usage.plan !== 'pro') || typeof usage.has_key !== 'boolean'
    || (usage.scan_limit !== null && typeof usage.scan_limit !== 'number')) return null
  return usage as PlayUsage
}

export async function readPlayPreview(): Promise<{ usage: PlayUsage; now: number } | null> {
  const answer = await fetch('/api/usage', { cache: 'no-store', signal: AbortSignal.timeout(10000) })
    .then(response => response.ok ? response.json() : null).catch(() => null)
  const usage = readPlayUsage(answer)
  return usage && Number.isSafeInteger(answer?.preview_now) && answer.preview_now > 0
    ? { usage, now: answer.preview_now } : null
}
