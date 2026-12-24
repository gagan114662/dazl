// Whether a discovery lead is a hiring lead, by its wording or by a proof page on a job board or a jobs or careers path. A careers
// page lists roles in general, so this is not proof of one posting (why-now.ts reads that from the posting's own address). Apart from
// timing-proof.ts because the lead card reads it in the browser, and that file reaches node: modules.
import { isHiringTrigger } from './scoreboard.ts'

// isHiringTrigger reads "X is looking for a" as hiring. A posting's plural wording of the same claim ("The team at X are looking for a")
// names hiring too. Any other "are looking for a" does not: customers look for a faster tool, and a buyer's "we're looking for a" names
// a vendor at least as often as a hire.
export const discoveryHiringSignal = (signal: string): boolean =>
  isHiringTrigger(signal) || /^\s*(?:recruiting|looking\s+for)\s+(?:an?\s+)?\S/i.test(signal) ||
  /\bthe\s+team\s+at\s[^.!?;]{1,80}?\s+are\s+looking\s+for\s+an?\s/i.test(signal)

export function isDiscoveryHiringLead(lead: { signal: string; evidence_url: string }): boolean {
  if (discoveryHiringSignal(lead.signal)) return true
  let url: URL
  try { url = new URL(lead.evidence_url) } catch { return false }
  if (/(^|\.)(?:jobbank\.gc\.ca|indeed\.[a-z.]+|ziprecruiter\.com|myworkdayjobs\.com|greenhouse\.io|lever\.co|ashbyhq\.com|workopolis\.com|workopia\.io)$/i.test(url.hostname)) return true
  return /(?:^|\/)(?:jobs?|careers|vacancies|postings)(?:\/|$)/i.test(url.pathname)
}
