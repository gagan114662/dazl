// #2250: in the owner's funded SaaS search on dazl.ai (release 879182be), a lead's proof sentence opened with its own day, the
// proof check dropped that day as older than the 365-day reason limit, and the Leads row, the "why we picked it" line and the
// company update then said "No dated source" and "event date unknown". The page does carry a date. The lead below has that saved
// row's shape with the company and its details changed; its timing note is the stored text, word for word.
import assert from 'node:assert/strict'
import test from 'node:test'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { opportunityCard, type CardLead } from '../lib/scan/opportunity.ts'
import { whyNow } from '../lib/scan/why-now.ts'
import { reasonStaleNote } from '../lib/discover/reason-dates.ts'

const signal = 'November 19, 2025 : Northwall Security , a security platform for web teams, today announced it has raised $9 million in Series A funding led by'
const dropped = {
  id: 'f'.repeat(24), company: 'Northwall Security', signal, evidence_excerpt: signal,
  source_url: 'https://www.northwall.example/news/northwall-security-raises-9m-series-a',
  event_date: null, date_status: 'undated', review_reason: null, fit: 4, intent: 3, score: 65, confidence: 65,
  why: 'Northwall Security is a Series A B2B SaaS company that raised $9M in November 2025.',
  icp_match: null, company_domain: 'northwall.example', contact: null, source_kind: 'discover', published_at: null,
  timing_note: 'reason_stale: the reason is dated 2025-11-19, 400 days ago; the limit is 365 days. It is not a reason to act now.',
  enrichments: [],
}

test('#2250 a lead whose day was dropped as too old names that day and why, never "No dated source"', () => {
  const line = 'event date 19 Nov 2025 (older than the 365-day limit, so not a reason to write now)'
  assert.equal(leadCardSummary(dropped as CardLead).date, line)
  assert.equal(whyNow(dropped, 'Series A SaaS companies that are hiring').date, line)
  assert.equal(opportunityCard(dropped as CardLead).whyNow.dateNote, '2025-11-19, older than the 365-day limit')
})

test('#2250 a lead whose day was dropped as a future date names that day as not trusted', () => {
  const future = { ...dropped, timing_note: reasonStaleNote('2027-03-01', -60, 365) }
  assert.equal(leadCardSummary(future as CardLead).date, 'event date 1 Mar 2027 (in the future, so not trusted)')
  assert.equal(opportunityCard(future as CardLead).whyNow.dateNote, '2027-03-01, in the future, so not trusted')
})

test('#2250 an undated lead with any other timing note still reads "No dated source"', () => {
  // The most common other note on undated saved leads in production.
  const unchecked = { ...dropped, timing_note: 'Proof could not be checked.' }
  assert.equal(leadCardSummary(unchecked as CardLead).date, 'No dated source')
  assert.equal(opportunityCard(unchecked as CardLead).whyNow.dateNote, 'event date unknown')
})
