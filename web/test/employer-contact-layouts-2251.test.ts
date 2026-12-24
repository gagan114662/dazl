import test from 'node:test'
process.env.DAZL_BUYER_RESEARCH_AGENT = '0'
import assert from 'node:assert/strict'
import { enrichLeads, verifyContact } from '../lib/discover/enrich.ts'
import { checkEmailSource, type CheckedLead } from '../lib/discover/check.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { verifyBuyerEvidence } from '../lib/search/hermes-verify.ts'
import { readThroughPublicReader } from '../lib/search/public-reader.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// #2251: the other-employer refusal in harder page layouts. Fixtures are anonymised public wording with made-up names.
const row = (email: string) => `Full Name Email Institution Department Alex Collins ${email} West Lab AI &amp; Earth and Environmental Sciences`
const speakers = 'https://stat.north-university.example/conference'
const speakerLead = { company: 'North University', domain: 'stat.north-university.example', person: null } as never
const speakerCandidate = (email: string) => ({ domain: 'stat.north-university.example', person: 'Alex Collins', title: null, person_source_url: speakers, email, email_source_url: speakers, linkedin_url: null })
const readHtml = (url: string, html: string) => seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })

// Nested sections: the speaker directory with a subheading between the outside heading and the row.
for (const [label, subheadings] of [['one', '<h3>Keynote</h3>'], ['two', '<h3>Keynote</h3><h4>Contact</h4>']] as const) test(`#2251 a speaker row ${label} subheading${label === 'one' ? '' : 's'} below the speakers heading does not supply the buyer email`, () => {
  const email = 'alexcollins@west-lab.example'
  const page = readHtml(speakers, `<title>CASE Speakers</title><h2>SPEAKERS</h2>${subheadings}<p>${row(email)}</p>`)
  assert.equal(verifyContact(speakerLead, speakerCandidate(email), new Map([[speakers, page]])).email, null)
})

test('#2251 a rendered speaker row below a subheading does not supply the buyer email', async () => {
  const email = 'alexcollins@west-lab.example'
  const reading = `Title: CASE Speakers\n\nMarkdown Content:\nAlumni Graduate Students Staff Graduate Program Undergraduate Program Research Research Areas Research Centers Events 60th Anniversary Conference CASE Speakers CASE Home About Speakers Travel Schedule\n\n## SPEAKERS\n\n### Keynote\n\n${row(email).replace('&amp;', '&')}`
  const originalFetch = globalThis.fetch
  const originalSetting = process.env.DAZL_PUBLIC_READER
  process.env.DAZL_PUBLIC_READER = '1'
  globalThis.fetch = async () => new Response(reading, { status: 200 })
  try {
    const page = await readThroughPublicReader(speakers, { gapMs: 0 })
    assert.ok(page)
    assert.equal(verifyContact(speakerLead, speakerCandidate(email), new Map([[speakers, page]])).email, null)
  } finally {
    globalThis.fetch = originalFetch
    if (originalSetting === undefined) delete process.env.DAZL_PUBLIC_READER
    else process.env.DAZL_PUBLIC_READER = originalSetting
  }
})

test('#2251 the second contact listed under one speakers heading does not supply the buyer email', () => {
  const email = 'riley@east-lab.example'
  const page = readHtml(speakers, `<title>CASE</title><h2>SPEAKERS</h2><h3>Keynote</h3><p>${row('alexcollins@west-lab.example')}</p><h3>Panel</h3><p>Riley Morgan ${email} East Lab Statistics</p>`)
  const candidate = { ...speakerCandidate(email), person: 'Riley Morgan' }
  assert.equal(verifyContact(speakerLead, candidate, new Map([[speakers, page]])).email, null)
})

const harbor = 'https://harbor-works.example/summit'
const harborLead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
const harborCandidate = (email: string, url = harbor) => ({ domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null })

test('#2251 on the buyer\'s own speakers page its own staff keep their email and a guest speaker does not', () => {
  const html = '<title>Speakers | Harbor Works Summit</title><h2>Speakers</h2><h3>Our team</h3><p>Alex Ellis Director alex@consultant.example</p><h3>Guest speakers</h3><p>Morgan Vale Director morgan@other.example</p>'
  const page = readHtml(harbor, html)
  assert.equal(verifyContact(harborLead, harborCandidate('alex@consultant.example'), new Map([[harbor, page]])).email, 'alex@consultant.example')
  assert.equal(verifyContact(harborLead, { ...harborCandidate('morgan@other.example'), person: 'Morgan Vale' }, new Map([[harbor, page]])).email, null)
})

for (const [inner, expected] of [['<h3>Partners</h3><h4>Advisors</h4>', null], ['<h3>Advisors</h3>', 'alex@other.example']] as const) test(`#2251 ${expected ? 'a plain subheading under the buyer\'s own staff keeps' : 'a partners heading nested inside the buyer\'s own staff refuses'} the email`, () => {
  const page = readHtml(harbor, `<title>Harbor Works</title><h2>Our team</h2>${inner}<p>Alex Ellis Director alex@other.example</p>`)
  assert.equal(verifyContact(harborLead, harborCandidate('alex@other.example'), new Map([[harbor, page]])).email, expected)
})

for (const [outer, expected] of [['Partners', null], ['Program', 'alex@other.example']] as const) test(`#2251 a staff heading under another publisher's ${outer.toLowerCase()} heading ${expected ? 'keeps' : 'does not shield'} the first-pass email`, async () => {
  const url = 'https://events.example/summit', email = 'alex@other.example'
  const page = readHtml(url, `<title>Summit</title><h2>${outer}</h2><h3>Our team</h3><p>Harbor Works. Alex Ellis Director ${email}</p>`)
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', email, email_source_url: url }
  assert.equal((await checkEmailSource(lead, [page])).email, expected)
})

// The proposed domain is the model's guess: the staff heading shields a contact only where the address spells the buyer's name.
for (const [domain, expected] of [['harbor-works.example', 'alex@other.example'], ['hw-group.example', null]] as const) test(`#2251 the buyer's staff heading ${expected ? 'shields a first-pass contact on a domain that spells' : 'does not shield a first-pass contact on a proposed domain that does not spell'} the buyer's name`, async () => {
  const url = `https://${domain}/summit`, email = 'alex@other.example'
  const page = readHtml(url, `<title>Speakers | Harbor Works Summit</title><h2>Speakers</h2><h3>Our team</h3><p>Harbor Works. Alex Ellis Director ${email}</p>`)
  const lead = { company: 'Harbor Works', domain, person: 'Alex Ellis', title: 'Director', email, email_source_url: url }
  assert.equal((await checkEmailSource(lead, [page])).email, expected)
})

// Several affiliations: #2251's anonymised public team-page wording, before it was shortened to one affiliation.
const team = 'https://north-university.example/our-team/'
const twoAffiliations = 'Alex M. Ellis is a Senior Staff Scientist at the West Institute’s Laboratory and the Professor of Earth Sciences at East University. Email: aellis@west.example'
for (const title of ['Senior Staff Scientist', null]) test(`#2251 a person whose two stated employers are both other organisations does not lend the site owner an email${title ? '' : ' (no role proposed)'}`, () => {
  const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
  const candidate = { domain: 'north-university.example', person: 'Alex M. Ellis', title, person_source_url: team, email: 'aellis@west.example', email_source_url: team, linkedin_url: null }
  assert.equal(verifyContact(lead, candidate, new Map([[team, { url: team, title: 'Our Team', page_age: null, text: twoAffiliations }]])).email, null)
})

const teamPage = (text: string) => { const url = 'https://harbor-works.example/team'; return { url, seen: new Map([[url, { url, title: 'Team', page_age: null, text }]]) } }
for (const wording of ['Alex Ellis Director at Harbor Works and Advisor at West Institute', 'Alex Ellis, Advisor at West Institute and Director at Harbor Works.', 'Alex Ellis Director at Harbor Works and Advisor at West Institute LLC', 'Alex Ellis Director At Harbor Works And Advisor At West Institute'])
  for (const [email, expected] of [['alex@westinstitute.example', null], ['alex@consultant.example', 'alex@consultant.example'], ['alex@harborworks.example', 'alex@harborworks.example']] as const)
    test(`#2251 "${wording}" ${expected ? 'keeps' : 'refuses'} ${email}`, () => {
      const { url, seen } = teamPage(`${wording} ${email}`)
      assert.equal(verifyContact(harborLead, harborCandidate(email, url), seen).email, expected)
    })

// With no role proposed, an employer without evidence beside one with a legal form may be the buyer under another name.
for (const [title, email, expected] of [[null, 'alex@consultant.example', 'alex@consultant.example'], [null, 'alex@westinstitute.example', null], ['Director', 'alex@consultant.example', null]] as const) test(`#2251 "Director at West Institute LLC and Advisor at Meridian" ${expected ? 'keeps' : 'refuses'} ${email} ${title ? 'for the proposed director role' : 'with no role proposed'}`, () => {
  const { url, seen } = teamPage(`Alex Ellis Director at West Institute LLC and Advisor at Meridian ${email}`)
  assert.equal(verifyContact(harborLead, { ...harborCandidate(email, url), title }, seen).email, expected)
})

// A buyer-side affiliation beside the proposed role never loosens the single-employer refusal.
for (const buyerSide of ['Consultant for Harbor Works', 'speaker at Harbor Works']) test(`#2251 "${buyerSide}" beside the proposed role at another employer does not keep its mailbox`, () => {
  const email = 'alex@consultant.example', { url, seen } = teamPage(`Alex Ellis, ${buyerSide} and Director at West Agency LLC ${email}`)
  assert.equal(verifyContact(harborLead, harborCandidate(email, url), seen).email, null)
})

// A past role printed before the proposed one belongs to that earlier role alone.
for (const [wording, email, title, expected] of [
  ['Alex Ellis, former Advisor at Harbor Works and Director at West Agency LLC', 'alex@westagency.example', 'Director', null],
  ['Alex Ellis, former Advisor at Harbor Works and Director at West Agency LLC', 'alex@consultant.example', 'Director', null],
  ['Alex Ellis, formerly at Harbor Works and now Director at West Agency LLC', 'alex@westagency.example', 'Director', null],
  ['Alex Ellis, former Director at Harbor Works, Advisor at West Institute LLC', 'alex@westinstitute.example', 'Advisor', null],
  ['Alex Ellis, former Director at West Agency LLC', 'alex@consultant.example', 'Director', 'alex@consultant.example'],
  ['Alex Ellis Advisor at West Institute LLC and former Director at Harbor Works', 'alex@westinstitute.example', 'Director', null],
  ['Alex Ellis Advisor at West Institute LLC and former Director at Harbor Works', 'alex@consultant.example', 'Director', null],
  ['Alex Ellis, former Advisor at West Institute LLC and Director at Harbor Works', 'alex@westinstitute.example', 'Director', null],
] as const) test(`#2251 "${wording}" ${expected ? 'keeps' : 'refuses'} ${email} for the proposed ${title.toLowerCase()} role`, () => {
  const { url, seen } = teamPage(`${wording} ${email}`)
  assert.equal(verifyContact(harborLead, { ...harborCandidate(email, url), title }, seen).email, expected)
})

// The proposed role printed more than once: a past occurrence never hides a current one, and when every occurrence is past the
// person's current affiliations are read as when no role is proposed. Two or more affiliations before the proposed role are each read.
for (const [wording, email, title, expected] of [
  ['Alex Ellis former Director at Harbor Works and Director at West Institute LLC', 'alex@westinstitute.example', 'Director', null],
  ['Alex Ellis, former Director at Harbor Works and Director at West Institute LLC', 'alex@westinstitute.example', 'Director', null],
  ['Alex Ellis former Director at West Agency LLC and Director at Harbor Works', 'alex@westagency.example', 'Director', null],
  ['Alex Ellis former Director at Harbor Works and Advisor at West Institute LLC', 'alex@westinstitute.example', 'Director', null],
  ['Alex Ellis, former Director at Harbor Works and Advisor at West Institute LLC', 'alex@westinstitute.example', 'Director', null],
  ['Alex Ellis former Director at Harbor Works and Advisor at West Institute LLC', 'alex@westinstitute.example', null, null],
  ['Alex Ellis former Director at Harbor Works and Advisor at West Institute', 'alex@consultant.example', 'Director', 'alex@consultant.example'],
  ['Alex Ellis, Advisor at West LLC and former Director at Harbor Works', 'alex@west.example', 'Director', null],
  ['Alex Ellis Advisor at West LLC and Trustee at East LLC and Director at Harbor Works', 'alex@west.example', 'Director', null],
  ['Alex Ellis Advisor at West LLC and Trustee at East LLC and Director at Harbor Works', 'alex@east.example', 'Director', null],
  ['Alex Ellis Advisor at West LLC and Trustee at East LLC and Director at Harbor Works', 'alex@consultant.example', 'Director', 'alex@consultant.example'],
  ['Alex Ellis Advisor at West LLC and Trustee at East LLC and Director at Harbor Works', 'alex@harborworks.example', 'Director', 'alex@harborworks.example'],
  ['Alex Ellis, former Advisor at West LLC and Trustee at East LLC and Director at Harbor Works', 'alex@east.example', 'Director', null],
  ['Alex Ellis, former Advisor at West LLC and Trustee at East LLC and Director at Harbor Works', 'alex@west.example', 'Director', null],
] as const) test(`#2251 "${wording}" ${expected ? 'keeps' : 'refuses'} ${email} ${title ? `for the proposed ${title.toLowerCase()} role` : 'with no role proposed'}`, () => {
  const { url, seen } = teamPage(`${wording} ${email}`)
  assert.equal(verifyContact(harborLead, { ...harborCandidate(email, url), title }, seen).email, expected)
})

test('#2251 a person whose stated employers are all shown to be other organisations loses an unrelated mailbox too', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@consultant.example'
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at West Institute LLC and Advisor at East Lab Inc ${email}` }
  assert.equal(verifyContact(harborLead, harborCandidate(email, url), new Map([[url, page]])).email, null)
})

// Conflicting page copies: two readings of one address, one keeping the speakers heading and one flattening it away.
const summitHtml = (email: string) => `<title>Harbor Works Summit</title><h2>Speakers</h2><h3>Keynote</h3><p>Harbor Works. Alex Ellis, Director. ${email}</p>`
const flat = (email: string) => ({ url: harbor, title: 'Harbor Works Summit', page_age: null, text: `Speakers Keynote Harbor Works. Alex Ellis, Director. ${email}` })
const summitLead: CheckedLead = { company: 'Harbor Works', domain: null, signal: 'Hosts a summit', signal_date: null, evidence_url: harbor, evidence_quote: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'Summit host', proof: 'unseen', proof_read_by: null, quote_on_page: false, signal_seen: false, claim_lacks: [], date_on_page: false, page_age: null, date: null, date_source: null }
const answer = (email: string) => ({ domain: 'harbor-works.example', signal: 'Hosts a summit', signal_date: null, evidence_url: harbor, evidence_quote: null, person: 'Alex Ellis', title: 'Director', person_source_url: harbor, email, email_source_url: harbor, linkedin_url: null })

test('#2251 the flattened reading alone keeps the email, so the copies below are what refuses it', async () => {
  const email = 'alex@other.example'
  assert.equal((await verifyBuyerEvidence(summitLead, [flat(email)], answer(email))).email, email)
  assert.equal((await checkEmailSource({ company: 'Harbor Works', domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', email, email_source_url: harbor }, [flat(email)])).email, email)
})

for (const order of ['sectioned first', 'flattened first']) test(`#2251 search verification refuses the email when either reading of the page lists it under speakers (${order})`, async () => {
  const email = 'alex@other.example'
  const readings = [readHtml(harbor, summitHtml(email)), flat(email)]
  const got = await verifyBuyerEvidence(summitLead, order === 'sectioned first' ? readings : readings.reverse(), answer(email))
  assert.equal(got.email, null)
})

for (const order of ['sectioned first', 'flattened first']) test(`#2251 the first-pass email check reads every reading of the cited page (${order})`, async () => {
  const email = 'alex@other.example'
  const readings = [readHtml(harbor, summitHtml(email)), flat(email)]
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', email, email_source_url: harbor }
  assert.equal((await checkEmailSource(lead, order === 'sectioned first' ? readings : readings.reverse())).email, null)
})

const laterReadings = { flattened: (email: string, n: number) => ({ ...flat(email), text: `${flat(email).text} Updated ${n}.` }),
  'under a staff heading': (email: string, n: number) => readHtml(harbor, `<title>Harbor Works Summit</title><h2>Our team</h2><h3>Session ${n}</h3><p>Harbor Works. Alex Ellis, Director. ${email}</p>`) }
for (const kind of Object.keys(laterReadings) as (keyof typeof laterReadings)[]) test(`#2251 the reading that kept the speakers heading is still checked after four later readings of the page ${kind}`, async () => {
  const email = 'alex@other.example'
  const later = [1, 2, 3, 4].map(n => laterReadings[kind](email, n))
  assert.equal((await verifyBuyerEvidence(summitLead, [readHtml(harbor, summitHtml(email)), ...later], answer(email))).email, null)
})

// A reading whose line breaks alone put the address under the speakers heading, and the same text read again without them.
const linedText = (email: string) => `Speakers Harbor Works. Alex Ellis, Director. ${email}`
const unlined = (email: string, n?: number) => ({ url: harbor, title: 'Harbor Works Summit', page_age: null, text: `${linedText(email)}${n ? ` Updated ${n}.` : ''}` })
const lined = (email: string) => ({ ...unlined(email), lined: `Speakers\nHarbor Works. Alex Ellis, Director. ${email}` })

test('#2251 the reading without line breaks alone keeps the email, and the one with them alone refuses it', async () => {
  const email = 'alex@other.example'
  assert.equal((await verifyBuyerEvidence(summitLead, [unlined(email)], answer(email))).email, email)
  assert.equal((await verifyBuyerEvidence(summitLead, [lined(email)], answer(email))).email, null)
})

for (const order of ['lined first', 'unlined first']) test(`#2251 a later reading without line breaks does not replace the one whose lines put the address under speakers (${order})`, async () => {
  const email = 'alex@other.example'
  const readings = [lined(email), unlined(email)]
  assert.equal((await verifyBuyerEvidence(summitLead, order === 'lined first' ? readings : readings.reverse(), answer(email))).email, null)
})

test('#2251 the reading whose lines put the address under speakers is still checked after four later readings without line breaks', async () => {
  const email = 'alex@other.example'
  assert.equal((await verifyBuyerEvidence(summitLead, [lined(email), ...[1, 2, 3, 4].map(n => unlined(email, n))], answer(email))).email, null)
})

// Claude's web_fetch tool returns the page as Markdown-like text, or as HTML; enrichment keeps its headings for the contact check.
const fetchedSummit = { markdown: (heading: string, email: string) => `# Harbor Works Summit\n\n## ${heading}\n\n### Keynote\n\nHarbor Works. Alex Ellis, Director. ${email}`,
  html: (heading: string, email: string) => `<h1>Harbor Works Summit</h1><h2>${heading}</h2><h3>Keynote</h3><p>Harbor Works. Alex Ellis, Director. ${email}</p>`,
  'markdown quoting a tag': (heading: string, email: string) => `# Harbor Works Summit\n\nSession pages use <h2> headings.\n\n## ${heading}\n\n### Keynote\n\nHarbor Works. Alex Ellis, Director. ${email}` }
for (const format of Object.keys(fetchedSummit) as (keyof typeof fetchedSummit)[])
  for (const [heading, expected] of [['Speakers', null], ['Our team', 'alex@other.example']] as const) test(`#2251 enrichment ${expected ? 'keeps' : 'refuses'} a fetched contact nested under ${heading} (${format})`, async () => {
    const email = 'alex@other.example'
    const lead = { company: 'Harbor Works', domain: 'harbor-works.example', signal: 'Summit', signal_date: null, evidence_url: harbor, evidence_quote: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: '' } as const
    const data = fetchedSummit[format](heading, email)
    const fetch: typeof globalThis.fetch = async () => sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [
      { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_fixture', content: { type: 'web_fetch_result', url: harbor, content: { title: 'Harbor Works Summit', source: { type: 'text', data } } } },
      { type: 'text', text: JSON.stringify({ domain: lead.domain, person: 'Alex Ellis', title: 'Director', person_source_url: harbor, email, email_source_url: harbor }) },
    ], usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } } }))
    const result = await enrichLeads([lead], {}, { apiKey: 'fixture-only', fetch })
    assert.equal(result.leads[0].email, expected)
  })

test('#2251 the pages enrichment hands on keep an earlier lead\'s reading of the page beside a later flattened one', async () => {
  const email = 'alex@other.example'
  const leads = ['Harbor Works', 'Pier Supply'].map(company => ({ company, domain: null, signal: 'Summit', signal_date: null, evidence_url: harbor, evidence_quote: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: '' }) as const)
  const readings = [summitHtml(email), flat(email).text]
  const fetch: typeof globalThis.fetch = async () => sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [
    { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_fixture', content: { type: 'web_fetch_result', url: harbor, content: { title: 'Harbor Works Summit', source: { type: 'text', data: readings.shift() ?? '' } } } },
    { type: 'text', text: JSON.stringify({ domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null }) },
  ], usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } } }))
  const result = await enrichLeads([...leads], {}, { apiKey: 'fixture-only', fetch }, 1)
  assert.equal(readings.length, 0)
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', email, email_source_url: harbor }
  assert.equal((await checkEmailSource(lead, result.seen)).email, null)
})

// A mailbox on a past employer's name is that employer's address, however the past role is worded. A past role alone does not
// veto a mailbox that is not on its name, or one that is also on the buyer's name.
for (const [wording, email, title, expected] of [
  ['Alex Ellis former Director at West Institute', 'alex@westinstitute.example', 'Director', null],
  ['Alex Ellis, formerly at West LLC', 'alex@west.example', 'Director', null],
  ['Alex Ellis was previously Director at West Agency LLC', 'alex@westagency.example', null, null],
  ['Alex Ellis, Director at Harbor Works and former Advisor at West LLC', 'alex@west.example', 'Director', null],
  ['Alex Ellis is Director at Harbor Works and was previously at West LLC', 'alex@west.example', 'Director', null],
  ['Alex Ellis, Professor Emeritus at West University', 'alex@west.example', null, null],
  ['Alex Ellis former Director at West Institute', 'alex@consultant.example', 'Director', 'alex@consultant.example'],
  ['Alex Ellis, former Director at Harbor Group and now Director at Harbor Works', 'alex@harbor.example', 'Director', 'alex@harbor.example'],
  ['Alex Ellis Director for the past five years at Harbor Works', 'alex@harbor.example', 'Director', 'alex@harbor.example'],
] as const) test(`#2251 past role: "${wording}" ${expected ? 'keeps' : 'refuses'} ${email} ${title ? 'with a proposed role' : 'with no role proposed'}`, () => {
  const { url, seen } = teamPage(`${wording} ${email}`)
  assert.equal(verifyContact(harborLead, { ...harborCandidate(email, url), title }, seen).email, expected)
})
