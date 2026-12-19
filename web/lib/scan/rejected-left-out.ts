// Refs #754 (part of #385). A later search leaves out a company the account rejected (lib/scan/runner.ts records each one
// in the search's run report as `dropped:previously_rejected:<reason>:<feedback id>`). This turns that record into what the
// person reads: each company once, the reason in plain words, and the lead whose release undoes the rejection.
// Pure and safe to load in the browser: no store access. Codes and feedback ids never leave this module.

const WORDS: Record<string, string> = {
  wrong_industry: 'wrong industry', wrong_location: 'wrong location', competitor: 'competitor',
  existing_relationship: 'already a customer', not_useful: 'not useful', wrong_person: 'wrong person', wrong_timing: 'wrong timing',
}
// Own keys only: a stored reason this build does not know shows no reason, never a code.
export function rejectionWords(reason: string): string | null {
  return Object.prototype.hasOwnProperty.call(WORDS, reason) ? WORDS[reason] : null
}

// lead_id null: the account no longer has the rejected lead (the reader checks; the feedback row itself keeps the
// old id), so the company is named but has nothing to undo from.
// found: how many of the search's candidates this one line stands for (the same company on several pages or under
// another spelling), so the list can be reconciled with a count of candidates left out.
export interface LeftOut { company: string; why: string | null; lead_id: string | null; found: number }
export interface ActiveRejection { id: string; lead_id: string | null }

const FATE = /^dropped:previously_rejected:([a-z_]+):([A-Za-z0-9]+)$/
type Candidate = { company?: unknown; fate?: unknown } | null
const candidatesOf = (report: unknown): Candidate[] => {
  const list = (report as { candidates?: unknown } | null)?.candidates
  return Array.isArray(list) ? list as Candidate[] : []
}
const fateOf = (c: Candidate) => typeof c?.fate === 'string' ? FATE.exec(c.fate) : null

// The feedback ids one search recorded, each once: the only rejections the store needs to be asked about.
export function rejectionIdsIn(reports: readonly unknown[] | null): string[] {
  const ids = new Set<string>()
  for (const report of reports ?? []) for (const c of candidatesOf(report)) { const m = fateOf(c); if (m) ids.add(m[2]) }
  return [...ids]
}

// `reports`: every attempt's run report for one search. `active`: the account's rejections that have not been undone.
// A rejection undone since the search is not listed. A company found on several pages, or under another spelling, is
// one line, under the name the search found first. One release undoes everything a lead taught, so two rejections
// from one lead are one line too. A retried search repeats its candidates: `found` is the most any one attempt saw.
export function rejectedLeftOut(reports: readonly unknown[] | null, active: readonly ActiveRejection[]): LeftOut[] {
  const byId = new Map(active.map(row => [row.id, row]))
  const lines = new Map<string, LeftOut>()
  for (const report of reports ?? []) {
    const inThisAttempt = new Map<string, number>()
    for (const c of candidatesOf(report)) {
      const m = fateOf(c)
      const row = m ? byId.get(m[2]) : undefined
      if (!m || !row) continue
      const key = row.lead_id ? `lead:${row.lead_id}` : `feedback:${row.id}`
      const n = (inThisAttempt.get(key) ?? 0) + 1
      inThisAttempt.set(key, n)
      const line = lines.get(key)
      if (line) { line.found = Math.max(line.found, n); continue }
      const company = typeof c?.company === 'string' ? c.company.trim() : ''
      lines.set(key, { company: company || 'A company', why: rejectionWords(m[1]), lead_id: row.lead_id, found: n })
    }
  }
  return [...lines.values()]
}

// The run report keeps a bounded number of candidates: past that, some left-out companies may not be listed.
export function listIsPartial(reports: readonly unknown[] | null): boolean {
  return (reports ?? []).some(report => {
    const r = report as { truncated?: { candidates?: unknown }; truncated_for_size?: unknown } | null
    return r?.truncated_for_size === true || (typeof r?.truncated?.candidates === 'number' && r.truncated.candidates > 0)
  })
}
