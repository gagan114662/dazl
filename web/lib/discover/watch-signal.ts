import { classifySignalFreshness } from './signal-freshness.ts'
import { signalIdentity } from './signal-identity.ts'
import { isPersonName } from '../people/job-title-name.ts'

type WatchSignal = { name: string | null; source_url: string | null; event_date: string | null; event_date_proof: string | null }

export function watchSignalKey(lead: WatchSignal): string | null {
  const key = signalIdentity(lead.name, lead.source_url)
  const date = lead.event_date
  if (!key || !isPersonName(lead.name) || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !['page_bound', 'page_structured', 'ats_structured'].includes(lead.event_date_proof ?? '')) return null
  const at = new Date(`${date}T00:00:00Z`)
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === date ? `signal:${key}` : null
}

export function watchSignalFreshness(lead: WatchSignal, seen: ReadonlySet<string>, previousRun: number | null, currentRun: number): boolean | null {
  const key = watchSignalKey(lead)
  if (!key) return null
  const current = new Date(currentRun * 1000)
  if (!Number.isFinite(current.getTime())) return false
  const currentDay = current.toISOString().slice(0, 10)
  if (!lead.event_date || lead.event_date > currentDay) return false
  if (previousRun === null) return !seen.has(key)
  const previous = new Date(previousRun * 1000)
  if (!Number.isFinite(previous.getTime())) return false
  const known = seen.has(key) ? new Set([key.slice('signal:'.length)]) : new Set<string>()
  return classifySignalFreshness({ person: lead.name, sourceUrl: lead.source_url, eventDate: lead.event_date }, known,
    previous.toISOString().slice(0, 10), currentDay) === 'new'
}
