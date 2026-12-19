// #1590: a new person in the buying role is a timing clue, never proof the company has budget. Shown wherever such a lead's signal is
// shown. "New in role since <date>" is said only for a machine-verified appointment date under 90 days old (the same window the HOT label uses), so
// an old or undated change is never shown as new. Pure and browser-safe (the Leads view imports it).
import { hotSignalKind, hotSignalWithinWindow } from '../search/hot-signals.ts'

export const NEW_LEADER_NOT_BUDGET = 'A new leader is a timing clue, not proof of budget.'
// The stored kind decides first; the signal's own words are the fallback, read by the rule the HOT label already uses.
export const isNewLeaderSignal = (signal: string | null | undefined, kind?: string | null): boolean => kind === 'leadership_change' || hotSignalKind(signal ?? '') === 'new_role'
// day_verified is the card's own verdict that the cited source proves the day (eventDayVerified: a date with no machine proof, or
// with no verdict at all, is not one). Only such a day is said; a date the model claimed and nothing proved is never shown as a start.
export function newLeaderTimingLine(lead: { signal?: string | null; signal_kind?: string | null; event_date?: string | null; day_verified?: boolean }, now: Date = new Date()): string | null {
  if (!isNewLeaderSignal(lead.signal, lead.signal_kind)) return null
  return lead.day_verified === true && hotSignalWithinWindow('new_role', lead.event_date, now) ? `New in role since ${lead.event_date}. ${NEW_LEADER_NOT_BUDGET}` : NEW_LEADER_NOT_BUDGET
}
