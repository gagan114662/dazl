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

type PlayUsage = {
  has_key: boolean
  plan: 'free' | 'pro'
  scan_limit: number | null
  scans_used: number
  scheduled_model: 'subscription' | 'provider' | 'unavailable'
  scheduled_trial?: { cap: number | null; state: 'eligible' | 'exhausted' | 'unavailable' } | null
}

export function playAllowance(usage: PlayUsage, dailyWatch: boolean): string {
  const daily = dailyWatch && usage.plan === 'free' ? ' Daily repeats skip a day if another search already started that UTC day.' : ''
  if (!usage.has_key && !usage.scheduled_trial) return 'Requires an eligible connected provider. This play pauses without one.'
  if (usage.scheduled_model === 'unavailable') return 'The service subscription is currently unavailable.'
  const limit = usage.scan_limit
  const monthlyUsedUp = limit !== null && usage.scans_used >= limit
    ? `The monthly allowance of ${limit} workspace searches is used up.` : ''
  if (usage.has_key) {
    const method = usage.scheduled_model === 'subscription' ? 'Uses the Dazl subscription for its model calls.' : 'Uses your connected provider for its model calls.'
    const countLimit = limit === null ? 'No monthly search-count limit.'
      : monthlyUsedUp || `${limit - usage.scans_used} of ${limit} workspace searches left this month.`
    return `${method} ${countLimit}${daily}`
  }
  const trial = usage.scheduled_trial!
  if (trial.state === 'exhausted') return `The free trial allowance is used up. This play cannot run on it.`
  if (trial.state === 'unavailable') return `The free trial allowance is currently unavailable for this play.`
  const cap = trial.cap === null ? '' : ` (up to ${trial.cap} trial ${trial.cap === 1 ? 'search' : 'searches'} in total)`
  const quota = monthlyUsedUp ? ` ${monthlyUsedUp}` : ''
  return `This play is currently eligible to use the free trial allowance${cap}. Eligibility is checked again when it runs. Included Pro searches apply to manual searches.${daily}${quota}`
}

export function playConfirmation(query: string, next: string, allowance: string, action: 'Resume' | 'Save'): string {
  return `${action} this repeating search?\n\n${query}\n\nNext run: ${next}\nAllowance: ${allowance}`
}

function searchCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function readPlayUsage(value: unknown): PlayUsage | null {
  if (!value || typeof value !== 'object') return null
  const usage = value as Partial<PlayUsage>
  if ((usage.plan !== 'free' && usage.plan !== 'pro') || typeof usage.has_key !== 'boolean'
    || (usage.scheduled_model !== 'subscription' && usage.scheduled_model !== 'provider' && usage.scheduled_model !== 'unavailable')
    || (usage.scan_limit !== null && !searchCount(usage.scan_limit)) || !searchCount(usage.scans_used)) return null
  return usage as PlayUsage
}

export async function readPlayPreview(watchId?: string): Promise<{ usage: PlayUsage; now: number } | null> {
  const url = watchId ? `/api/usage?scheduled_watch=${encodeURIComponent(watchId)}` : '/api/usage'
  const answer = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(10000) })
    .then(response => response.ok ? response.json() : null).catch(() => null)
  const usage = readPlayUsage(answer)
  return usage && Number.isSafeInteger(answer?.preview_now) && answer.preview_now > 0
    ? { usage, now: answer.preview_now } : null
}
