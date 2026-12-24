// #2608 (owner's staging search, 2026-12-23, a request for funded startups that are hiring): a funding tracker's page said "<Company> has raised
// <total> across 2 recorded funding rounds. The latest is a <amount> Series A announced on <day>, led by <investor>." The lead quoted the
// second sentence and its card said the signal had no date. Two things kept the printed day off it: the dated sentence refers back to the
// company ("The latest") instead of naming it, and the lead names the company with a trailing "AI" the page never writes. The page text below
// keeps that page's layout and wording as dazl read it; the company, its investors, the comparable companies, the place, what it does, the
// amounts and the days are made up.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-12-23T23:05:00Z')
const DAY = '2026-10-03'
const TRACKER = { url: 'https://tracker.example/companies/northwind', title: 'Northwind Funding: Total Raised and Rounds', domain: 'northwind.ai' }
const QUOTE = 'The latest is a $9M Series A announced on 3 Oct 2026, led by Example Capital.'
const PAGE = 'Northwind Funding: Total Raised and Rounds Tracker Funding Sectors Regions Investors Exits Cohorts Benchmarks My dashboard Sectors › Industry AI › Design tools Northwind funding ' +
  'Northwind has raised $14M across 2 recorded funding rounds. ' + QUOTE + ' As of 23 Dec 2026 · each round links to its source where one is public ' +
  'Total raised $14M 2 rounds, all disclosed Latest round Series A $9M · 3 Oct 2026 Headquarters Example City Canada First recorded round Jul 2025 17 months ago ' +
  'What it does Develops software that helps engineers test product designs. Type AI-native Sector Industry AI Sub-sector Design tools ' +
  'Funding rounds Funding rounds of Northwind Announced Stage Amount Valuation Investors (lead in bold) Source 3 Oct 2026 Series A $9M — Example Capital Sample Ventures , Garage Fund Enter your email for the source ' +
  '14 Jul 2025 Seed $5M — Sample Ventures Enter your email for the source Comparable companies Raised against comparable companies Northwind $14M Contoso $14M Fabrikam $14M ' +
  'Companies comparable to Northwind, by region Company What it does Latest round Total raised Latest round date North America Contoso Makes planning software for factories. Series A $14M Nov 2025'

async function dated(page: string, quote = QUOTE, company = 'Northwind AI', at = TRACKER) {
  const lead: DiscoveredLead = {
    company, domain: at.domain, signal: quote, signal_date: DAY, evidence_url: at.url, evidence_quote: quote,
    person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'Fresh funding',
  }
  return checkLead(lead, [{ url: at.url, title: at.title, page_age: null, text: page }], async () => new Response('', { status: 404 }), 100, NOW)
}

test('a quoted round dated on the page counts when its sentence refers back to the company named just before it', async () => {
  const lead = await dated(PAGE)
  assert.equal(lead.proof, 'confirmed')
  assert.equal(lead.signal_seen, true)
  assert.equal(lead.date, DAY)
  assert.equal(lead.date_source, 'page')
  assert.equal(lead.date_on_page, true)
  // the company written as the page writes it, without the lead's trailing short word
  assert.equal((await dated(PAGE, QUOTE, 'Northwind')).date, DAY)
})

test('the day stays off the lead when the sentence before names someone else, or names the company only inside another subject', async () => {
  const swap = (before: string) => PAGE.replace('Northwind has raised $14M across 2 recorded funding rounds. ', before)
  for (const page of [
    swap('Contoso has raised $14M across 2 recorded funding rounds. '),
    swap('An investor in Northwind has raised $14M across 2 recorded funding rounds. '),
    swap('Northwind has raised $14M across 2 recorded funding rounds. Contoso has raised $4M. '),
    swap('Northwind has raised $14M across 2 recorded funding rounds; Contoso has raised $4M. '),
    swap('Northwind has raised $14M across 2 recorded funding rounds, and the city has raised $4M. '),
    swap('Northwind has raised $14M across 2 recorded funding rounds alongside Contoso. '),
    swap("Northwind's lead investor has raised $14M across 2 recorded funding rounds. "),
    swap('Investors backing Northwind have raised $14M across 2 recorded funding rounds. '),
    swap('Investors in Northwind have raised $14M across 2 recorded funding rounds. '),
    swap('The fund that backed Northwind has raised $14M across 2 recorded funding rounds. '),
    swap('The startup Northwind backed has raised $14M across 2 recorded funding rounds. '),
    swap('The fund Northwind raised has grown to $14M across 2 recorded funding rounds. '),
  ]) assert.equal((await dated(page)).date, null, page.slice(150, 310))
})

test('the referring sentence itself may not hand the day to another party, and an opener that is someone else does not refer back', async () => {
  for (const quote of [
    'The latest is a $9M Series A, while the city announced its grant on 3 Oct 2026.',
    'The latest round Contoso announced on 3 Oct 2026 is a $9M Series A.',
    'The latest is a $9M Series A for Contoso, announced on 3 Oct 2026.',
    "The latest is Contoso's $9M Series A announced on 3 Oct 2026.",
    "The latest round in the sector was Contoso's $9M Series A, announced on 3 Oct 2026.",
    'The company Contoso has raised $9M on 3 Oct 2026.',
    'The city announced a $9M grant on 3 Oct 2026, led by Example Capital.',
  ]) assert.equal((await dated(PAGE.replace(QUOTE, quote), quote)).date, null, quote)
})

test('another company whose name starts with the same word does not take the day its quote states', async () => {
  // the lead's trailing "AI" may be left out, but not replaced by another word or a number: "Northwind Capital" is not "Northwind AI"
  const quoted = async (quote: string) => (await dated(PAGE.replace(QUOTE, quote), quote)).date
  for (const quote of ['Northwind Capital raised a $9M Series A on 3 Oct 2026.', 'Northwind Labs raised a $9M Series A on 3 Oct 2026.', 'Northwind 7 raised a $9M Series A on 3 Oct 2026.'])
    assert.equal(await quoted(quote), null, quote)
  assert.equal(await quoted('Northwind raised a $9M Series A on 3 Oct 2026.'), DAY)
  assert.equal(await quoted('Northwind AI raised a $9M Series A on 3 Oct 2026.'), DAY)
})

test('a number in the company name is part of it', async () => {
  const before = (sentence: string) => PAGE.replace('Northwind has raised $14M across 2 recorded funding rounds. ', sentence)
  assert.equal((await dated(PAGE, QUOTE, 'Northwind 42')).date, null)
  assert.equal((await dated(before('Northwind 7 has raised $14M across 2 recorded funding rounds. '), QUOTE, 'Northwind 42')).date, null)
  assert.equal((await dated(before('Northwind 42 has raised $14M across 2 recorded funding rounds. '), QUOTE, 'Northwind 42')).date, DAY)
  for (const other of ['Northwind 42', 'Northwind Capital'])
    assert.equal((await dated(before(`${other} has raised $14M across 2 recorded funding rounds. `), QUOTE, 'Northwind 7')).date, null, other)
  assert.equal((await dated(before('Northwind 7 has raised $14M across 2 recorded funding rounds. '), QUOTE, 'Northwind 7')).date, DAY)
})

test('the sentence before may not bring in another organisation, named or not, that the reference could point to', async () => {
  const quote = 'The company announced a $9M Series A on 3 Oct 2026.'
  const page = (before: string, q = quote) => PAGE.replace('Northwind has raised $14M across 2 recorded funding rounds. ', before).replace(QUOTE, q)
  for (const before of [
    'Northwind has raised $14M and acquired a design startup. ',
    'Northwind has opened an office with a partner. ',
    'Northwind has secured its largest customer. ',
  ]) assert.equal((await dated(page(before), quote)).date, null, before)
  const forCustomer = 'The latest is a $9M Series A for a customer, announced on 3 Oct 2026.'
  assert.equal((await dated(page('Northwind has raised $14M across 2 recorded funding rounds. ', forCustomer), forCustomer)).date, null)
  // a funding sentence that brings in nobody else still dates the round
  assert.equal((await dated(page('Northwind has raised $14M across 2 recorded funding rounds. '), quote)).date, DAY)
})

test("on an investor's page, the round of a company it backed is not the investor's own dated event", async () => {
  const at = { url: 'https://tracker.example/investors/sample-ventures', title: 'Sample Ventures: Portfolio and Rounds', domain: 'sampleventures.example' }
  const investor = (before: string, quote: string) => `Sample Ventures: Portfolio and Rounds Tracker Funding Sectors Regions Investors ${before}${quote} ` +
    'As of 23 Dec 2026 · each round links to its source where one is public Portfolio Northwind Series A $9M · 3 Oct 2026 Contoso Seed $4M · 9 Jun 2026'
  for (const [before, quote] of [
    ['Sample Ventures has made 14 investments. ', 'The latest investment is a $9M Series A announced on 3 Oct 2026.'],
    ['Sample Ventures has backed 14 companies. ', 'The latest is a $9M Series A announced on 3 Oct 2026.'],
    ['Sample Ventures has led 12 rounds. ', 'The latest is a $9M Series A announced on 3 Oct 2026.'],
    ['Sample Ventures has raised 3 funds. ', 'The latest is a $9M Series A in Northwind, announced on 3 Oct 2026.'],
  ]) assert.equal((await dated(investor(before, quote), quote, 'Sample Ventures', at)).date, null, before + quote)
})

// #2608 independent review: ordinary investment nouns and currency amounts name no second actor.
test('a received investment and currency amounts preserve a referred-back funding day', async () => {
  for (const verb of ['received', 'secured']) {
    const page = PAGE.replace('Northwind has raised $14M across 2 recorded funding rounds. ', `Northwind has ${verb} a $14M investment. `)
    assert.equal((await dated(page)).date, DAY, verb)
  }
  for (const amount of ['US$9M', 'CAD 9M', 'EUR 9M']) {
    const quote = QUOTE.replace('$9M', amount)
    assert.equal((await dated(PAGE.replace(QUOTE, quote), quote)).date, DAY, amount)
  }
})

// Independent review: receiving investment does not introduce an investee; investing in another entity does.
test('an unnamed investee cannot lend its funding day to the investor', async () => {
  const quote = 'It closed a $9M Series A on 3 Oct 2026.'
  for (const before of [
    'Northwind has secured a board seat after investing in a robotics maker. ',
    'Northwind has launched a fund and invested in a robotics maker. ',
    'Northwind has launched a unit that invests in a robotics maker. ',
    'Northwind has secured an investment in a robotics maker. ',
    'Northwind has opened its first investment, a robotics maker. ',
  ]) {
    const page = PAGE.replace('Northwind has raised $14M across 2 recorded funding rounds. ', before).replace(QUOTE, quote)
    assert.equal((await dated(page, quote)).date, null, before)
  }
})
test('a capitalised word which is also a currency code is still another actor', async () => {
  for (const actor of ['Top', 'Try', 'All']) {
    const quote = `The latest round for ${actor} 9 was announced on 3 Oct 2026.`
    assert.equal((await dated(PAGE.replace(QUOTE, quote), quote)).date, null, actor)
  }
})
