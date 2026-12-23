import { signalIdentity } from './signal-identity.ts'

type Signal = { person: string | null | undefined; sourceUrl: string | null | undefined; eventDate: string | null | undefined }
export type SignalFreshness = 'new' | 'seen' | 'before' | 'unknown'

const day = (value: string | null | undefined): string | null => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null
}

export function classifySignalFreshness(signal: Signal, seen: ReadonlySet<string>, lastRunDay: string, today: string): SignalFreshness {
  const key = signalIdentity(signal.person, signal.sourceUrl)
  if (!key) return 'unknown'
  if (seen.has(key)) return 'seen'
  const event = day(signal.eventDate), last = day(lastRunDay), current = day(today)
  if (!event || !last || !current || last > current || event > current) return 'unknown'
  if (event < last) return 'before'
  // A date without a time cannot establish whether a same-day post followed the previous run.
  return event === last ? 'unknown' : 'new'
}
