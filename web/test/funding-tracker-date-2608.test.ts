// #2608 (owner's staging search, 2026-12-23, "Series A SaaS startups ... that are hiring"): a funding tracker's page said "<Company> has raised
// $20M across 2 recorded funding rounds. The latest is a $12M Series A announced on 22 Sep 2026, led by <investor>." The lead quoted the
// second sentence and its card said the signal had no date. Two things kept the printed day off it: the dated sentence refers back to the
// company ("The latest") instead of naming it, and the lead names the company with a trailing "AI" the page never writes. The page text below
// is that page's own wording as dazl read it, with the company, its founder, its investors and the comparable companies renamed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-12-23T23:05:00Z')
const URL_ = 'https://tracker.example/companies/northwind'
const QUOTE = 'The latest is a $12M Series A announced on 22 Sep 2026, led by Example Capital.'
const PAGE = 'Northwind Funding: Total Raised and Rounds Tracker Funding Sectors Regions Investors Exits Cohorts Benchmarks My dashboard Sectors › Industry AI › Engineering design & simulation Northwind funding ' +
  'Northwind has raised $20M across 2 recorded funding rounds. ' + QUOTE + ' As of 23 Dec 2026 · each round links to its source where one is public ' +
  'Total raised $20M 2 rounds, all disclosed Latest round Series A $12M · 22 Sep 2026 Headquarters Kitchener-Waterloo Canada First recorded round Aug 2025 16 months ago ' +
  'What it does Develops an AI system that uses reinforcement learning to perform physical design. Type AI-native Sector Industry AI Sub-sector Engineering design & simulation ' +
  'Funding rounds Funding rounds of Northwind Announced Stage Amount Valuation Investors (lead in bold) Source 22 Sep 2026 Series A $12M — Example Capital Sample Ventures , Garage Fund Enter your email for the source ' +
  '28 Aug 2025 Seed $8M — Sample Ventures Enter your email for the source Comparable companies Raised against comparable companies Northwind $20M Contoso $20M Fabrikam $20M ' +
  'Companies comparable to Northwind, by region Company What it does Latest round Total raised Latest round date North America Contoso Uses AI and physics models to design industrial processes. Series A $20M Oct 2025'

async function dated(page: string, quote = QUOTE, company = 'Northwind AI', signal_date: string | null = '2026-09-22') {
  const lead: DiscoveredLead = {
    company, domain: 'northwind.ai', signal: quote, signal_date, evidence_url: URL_, evidence_quote: quote,
    person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'Fresh funding',
  }
  return checkLead(lead, [{ url: URL_, title: 'Northwind Funding: Total Raised and Rounds', page_age: null, text: page }], async () => new Response('', { status: 404 }), 100, NOW)
}

test('a quoted round dated on the page counts when its sentence refers back to the company named just before it', async () => {
  const lead = await dated(PAGE)
  assert.equal(lead.proof, 'confirmed')
  assert.equal(lead.signal_seen, true)
  assert.equal(lead.date, '2026-09-22')
  assert.equal(lead.date_source, 'page')
  assert.equal(lead.date_on_page, true)
  // the company written as the page writes it, without the lead's trailing short word
  assert.equal((await dated(PAGE, QUOTE, 'Northwind')).date, '2026-09-22')
})

test('the day stays off the lead when the sentence before names someone else, or names the company only inside another subject', async () => {
  const swap = (before: string) => PAGE.replace('Northwind has raised $20M across 2 recorded funding rounds. ', before)
  for (const page of [
    swap('Contoso has raised $20M across 2 recorded funding rounds. '),
    swap('An investor in Northwind has raised $20M across 2 recorded funding rounds. '),
    swap('Northwind has raised $20M across 2 recorded funding rounds. Contoso has raised $9M. '),
    swap('Northwind has raised $20M across 2 recorded funding rounds; Contoso has raised $9M. '),
    swap('Northwind has raised $20M across 2 recorded funding rounds, and the city has raised $9M. '),
    swap('Northwind has raised $20M across 2 recorded funding rounds alongside Contoso. '),
    swap("Northwind's lead investor has raised $20M across 2 recorded funding rounds. "),
    swap('Investors backing Northwind have raised $20M across 2 recorded funding rounds. '),
    swap('The fund that backed Northwind has raised $20M across 2 recorded funding rounds. '),
  ]) assert.equal((await dated(page)).date, null, page.slice(170, 330))
})

test('the referring sentence itself may not hand the day to another party, and an opener that is someone else does not refer back', async () => {
  for (const quote of [
    'The latest is a $12M Series A, while the city announced its grant on 22 Sep 2026.',
    'The latest round Contoso announced on 22 Sep 2026 is a $12M Series A.',
    'The latest is a $12M Series A for Contoso, announced on 22 Sep 2026.',
    'The city announced a $12M grant on 22 Sep 2026, led by Example Capital.',
  ]) assert.equal((await dated(PAGE.replace(QUOTE, quote), quote)).date, null, quote)
})
