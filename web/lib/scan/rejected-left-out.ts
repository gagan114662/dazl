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

// lead_id null: the rejected lead no longer exists, so the company is named but has nothing to undo from.
export interface LeftOut { company: string; why: string | null; lead_id: string | null }
export interface ActiveRejection { id: string; lead_id: string | null }

const FATE = /^dropped:previously_rejected:([a-z_]+):([A-Za-z0-9]+)$/

// `reports`: every attempt's run report for one search. `active`: the account's rejections that have not been undone.
// A rejection undone since the search is not listed. A company found on several pages, or under another spelling, is
// listed once, under the name the search found first.
export function rejectedLeftOut(reports: readonly unknown[] | null, active: readonly ActiveRejection[]): LeftOut[] {
  const byId = new Map(active.map(row => [row.id, row]))
  const seen = new Set<string>()
  const out: LeftOut[] = []
  for (const report of reports ?? []) {
    const candidates = (report as { candidates?: unknown } | null)?.candidates
    if (!Array.isArray(candidates)) continue
    for (const c of candidates as ({ company?: unknown; fate?: unknown } | null)[]) {
      const m = typeof c?.fate === 'string' ? FATE.exec(c.fate) : null
      const row = m ? byId.get(m[2]) : undefined
      if (!m || !row || seen.has(row.id)) continue
      seen.add(row.id)
      // One release undoes everything a lead taught, so two rejections from one lead are one line.
      if (row.lead_id && out.some(l => l.lead_id === row.lead_id)) continue
      const company = typeof c?.company === 'string' ? c.company.trim() : ''
      out.push({ company: company || 'A company', why: rejectionWords(m[1]), lead_id: row.lead_id })
    }
  }
  return out
}

// The run report keeps a bounded number of candidates: past that, some left-out companies may not be listed.
export function listIsPartial(reports: readonly unknown[] | null): boolean {
  return (reports ?? []).some(report => {
    const r = report as { truncated?: { candidates?: unknown }; truncated_for_size?: unknown } | null
    return r?.truncated_for_size === true || (typeof r?.truncated?.candidates === 'number' && r.truncated.candidates > 0)
  })
}
