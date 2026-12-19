// #1590: a new person in the buying role is a timing clue, never proof the company has budget. Shown wherever such a lead's signal is
// shown. "New in role since <date>" is said only for a dated appointment under 90 days old (the same window the HOT label uses), so
// an old or undated change is never shown as new. Pure and browser-safe (the Leads view imports it).
import { hotSignalKind, hotSignalWithinWindow } from '../search/hot-signals.ts'

export const NEW_LEADER_NOT_BUDGET = 'A new leader is a timing clue, not proof of budget.'
// The stored kind decides first; the signal's own words are the fallback, read by the rule the HOT label already uses.
export const isNewLeaderSignal = (signal: string | null | undefined, kind?: string | null): boolean => kind === 'leadership_change' || hotSignalKind(signal ?? '') === 'new_role'
export function newLeaderTimingLine(signal: string | null | undefined, kind: string | null | undefined, eventDate: string | null | undefined, now: Date = new Date()): string | null {
  if (!isNewLeaderSignal(signal, kind)) return null
  return hotSignalWithinWindow('new_role', eventDate, now) ? `New in role since ${eventDate}. ${NEW_LEADER_NOT_BUDGET}` : NEW_LEADER_NOT_BUDGET
}
