import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyContact } from '../lib/discover/enrich.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { readThroughPublicReader } from '../lib/search/public-reader.ts'

// #2251: anonymised public team-page wording.
const url = 'https://north-university.example/our-team/'
const text = 'Alex M. Ellis is a Senior Staff Scientist at the West Institute’s Laboratory and the Professor of Earth Sciences at East University. Email: aellis@west.example'

test('#2251 a person listed at another employer does not lend their email to the site owner', () => {
  const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
  const candidate = { domain: 'north-university.example', person: 'Alex M. Ellis', title: 'Senior Staff Scientist', person_source_url: url, email: 'aellis@west.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text }
  const result = verifyContact(lead, candidate, new Map([[url, page]]))
  assert.equal(result.email, null)
})

test('#2251 another employer remains contrary evidence when no role was proposed', () => {
  const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
  const candidate = { domain: 'north-university.example', person: 'Alex M. Ellis', title: null, person_source_url: url, email: 'aellis@west.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

// #2251: anonymised public brokerage contact wording.
test('#2251 a brokerage mailbox printed for the buyer remains available', () => {
  const url = 'https://maple-agent.example/contact/'
  const text = 'For inquiries contact: Morgan Stone Realtor morgan@brokerage.example'
  const lead = { company: 'Maple Agent Realty', domain: 'maple-agent.example', person: null } as never
  const candidate = { domain: 'maple-agent.example', person: 'Morgan Stone', title: 'Realtor', person_source_url: url, email: 'morgan@brokerage.example', email_source_url: url, linkedin_url: null }
  const result = verifyContact(lead, candidate, new Map([[url, { url, title: 'Contact Morgan Stone', page_age: null, text }]]))
  assert.equal(result.email, 'morgan@brokerage.example')
})

// #2251: anonymised public office listing.
test('#2251 a matching .ca and .com business mailbox remains available', () => {
  const url = 'https://realty.example.ca/offices/priority/2795'
  const text = 'Jordan Clarke Sales Representative Realty Priority One Ltd. jordanclarke@realty.example.com Site'
  const lead = { company: 'Realty Priority One Ltd.', domain: 'realty.example.ca', person: null } as never
  const candidate = { domain: 'realty.example.ca', person: 'Jordan Clarke', title: 'Sales Representative', person_source_url: url, email: 'jordanclarke@realty.example.com', email_source_url: url, linkedin_url: null }
  const result = verifyContact(lead, candidate, new Map([[url, { url, title: 'Realty Priority One Ltd.', page_age: null, text }]]))
  assert.equal(result.email, 'jordanclarke@realty.example.com')
})

// #2251: anonymised public contact wording.
test('#2251 a shorter business mailbox domain remains available', () => {
  const url = 'https://wealth.example.com/advisor'
  const text = 'Contact information Sam J. Turner Portfolio Manager & Investment Advisor sam.turner@northern.example'
  const lead = { company: 'Northern Wealth Management', domain: 'wealth.example.com', person: null } as never
  const candidate = { domain: 'wealth.example.com', person: 'Sam J. Turner', title: 'Portfolio Manager & Investment Advisor', person_source_url: url, email: 'sam.turner@northern.example', email_source_url: url, linkedin_url: null }
  const result = verifyContact(lead, candidate, new Map([[url, { url, title: 'Sam J. Turner | Portfolio Manager & Investment Advisor', page_age: null, text }]]))
  assert.equal(result.email, 'sam.turner@northern.example')
})

// #2251: anonymised public external advisory board wording.
test('#2251 an external advisory-board member does not supply the buyer email', () => {
  const url = 'https://south-university.example/about/advisory.html'
  const text = 'Industry Advisory Board Members Name Company Title Email Taylor Grant Cedar Group Director, Quality Assurance taylor.grant@cedar.example Riley Morgan West Energy Senior Manager, Application Support & Sourcing Strategy riley.h.morgan@westenergy.example'
  const lead = { company: 'South University', domain: 'south-university.example', person: null } as never
  const candidate = { domain: 'south-university.example', person: 'Riley Morgan', title: 'Senior Manager, Application Support & Sourcing Strategy', person_source_url: url, email: 'riley.h.morgan@westenergy.example', email_source_url: url, linkedin_url: null }
  const result = verifyContact(lead, candidate, new Map([[url, { url, title: 'Industry Advisory Board : Department of Computer Science : South University', page_age: null, text }]]))
  assert.equal(result.email, null)
})

// #2251: anonymised public speaker-directory heading and row.
test('#2251 an external speaker section does not supply the buyer email', () => {
  const url = 'https://stat.north-university.example/conference'
  const lead = { company: 'North University', domain: 'stat.north-university.example', person: null } as never
  const candidate = { domain: 'stat.north-university.example', person: 'Alex Collins', title: null, person_source_url: url, email: 'alexcollins@west-lab.example', email_source_url: url, linkedin_url: null }
  const html = '<title>CASE Speakers</title><h2>SPEAKERS</h2><p>Full Name Email Institution Department Alex Collins alexcollins@west-lab.example West Lab AI &amp; Earth and Environmental Sciences</p>'
  const page = seenPage(url, { ...htmlToText(html), retrievedAt: 1 })
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

// #2251: anonymised public speaker-directory wording through the rendered-reader path.
test('#2251 a rendered external speaker section does not supply the buyer email', async () => {
  const url = 'https://stat.north-university.example/conference'
  const lead = { company: 'North University', domain: 'stat.north-university.example', person: null } as never
  const candidate = { domain: 'stat.north-university.example', person: 'Alex Collins', title: null, person_source_url: url, email: 'alexcollins@west-lab.example', email_source_url: url, linkedin_url: null }
  const reading = 'Title: CASE Speakers\n\nMarkdown Content:\nAlumni Graduate Students Staff Graduate Program Undergraduate Program Research Research Areas Research Centers Events 60th Anniversary Conference CASE Speakers CASE Home About Speakers Travel Schedule\n\n## SPEAKERS\n\nFull Name Email Institution Department Alex Collins alexcollins@west-lab.example West Lab AI & Earth and Environmental Sciences'
  const originalFetch = globalThis.fetch
  const originalSetting = process.env.DAZL_PUBLIC_READER
  process.env.DAZL_PUBLIC_READER = '1'
  globalThis.fetch = async () => new Response(reading, { status: 200 })
  try {
    const page = await readThroughPublicReader(url, { gapMs: 0 })
    assert.ok(page)
    assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
  } finally {
    globalThis.fetch = originalFetch
    if (originalSetting === undefined) delete process.env.DAZL_PUBLIC_READER
    else process.env.DAZL_PUBLIC_READER = originalSetting
  }
})

// #2251: anonymised public contact-page wording; the ISP domain remains subject to the existing refusal.
test('#2251 an ISP mailbox remains refused when printed for the buyer', () => {
  const url = 'https://rivertech.example/contactus'
  const text = 'Chris Vale Co-owner chris.vale@shaw.ca Send'
  const lead = { company: 'River Technology', domain: 'rivertech.example', person: null } as never
  const candidate = { domain: 'rivertech.example', person: 'Chris Vale', title: 'Co-owner', person_source_url: url, email: 'chris.vale@shaw.ca', email_source_url: url, linkedin_url: null }
  const result = verifyContact(lead, candidate, new Map([[url, { url, title: 'Contact us', page_age: null, text }]]))
  assert.equal(result.email, null)
})

// #2251: anonymised public contact wording.
test('#2251 a provider mailbox printed for the buyer remains available', () => {
  const url = 'https://fast-racing.example/contact'
  const text = 'CONTACT | Robin James Racing top of page CONTACT SEND Thanks for submitting! robin.rj@provider.example'
  const lead = { company: 'Robin James Racing', domain: 'fast-racing.example', person: null } as never
  const candidate = { domain: 'fast-racing.example', person: 'Robin James', title: null, person_source_url: url, email: 'robin.rj@provider.example', email_source_url: url, linkedin_url: null }
  const result = verifyContact(lead, candidate, new Map([[url, { url, title: 'CONTACT | Robin James Racing', page_age: null, text }]]))
  assert.equal(result.email, 'robin.rj@provider.example')
})
test('#2251 keeps a cross-domain address when the own page binds the person and role to the buyer', () => {
  const own = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: null, person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Taylor Reed', title: 'Owner', person_source_url: own, email: 'taylor@taylorreed.example', email_source_url: own, linkedin_url: null }
  const page = { url: own, title: 'Harbour HR', page_age: null, text: 'Harbour HR. Taylor Reed, Owner. taylor@taylorreed.example.' }
  assert.equal(verifyContact(lead, candidate, new Map([[own, page]])).email, 'taylor@taylorreed.example')
})

test('#2251 keeps a parent-domain mailbox on the buyer\'s named subsite directory', () => {
  const own = 'https://secondary.board.example/lakeside/contact-us/'
  const lead = { company: 'Lakeside Catholic Secondary School', domain: null, person: null } as never
  const candidate = { domain: 'secondary.board.example', person: 'Jordan Lane', title: 'Principal', person_source_url: own, email: 'lanej@board.example', email_source_url: own, linkedin_url: null }
  const page = { url: own, title: 'Staff', page_age: null, text: 'Lakeside Catholic Secondary School. Jordan Lane Principal LaneJ@board.example.' }
  assert.equal(verifyContact(lead, candidate, new Map([[own, page]])).email, 'lanej@board.example')
})

for (const title of [null, 'Chief Executive Officer']) test(`#2251 rejects a named outside employer with ${title ?? 'no proposed role'}`, () => {
  const url = 'https://north-university.example/team'
  const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
  const candidate = { domain: 'north-university.example', person: 'Alex Ellis', title, person_source_url: url, email: 'alex@west.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text: 'Alex Ellis is Chief Executive Officer of West Institute. alex@west.example' }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 keeps the buyer mailbox despite a structured namesake at another employer', () => {
  const url = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: 'harbourhr.example', person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Taylor Reed', title: 'Owner', person_source_url: url, email: 'taylor@taylorreed.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Harbour HR', page_age: null, text: 'Harbour HR. Taylor Reed, Owner. taylor@taylorreed.example.', structured_contacts: [{ name: 'Taylor Reed', role: 'Director', employer: 'West Institute', email: 'taylor@west.example' }] }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, 'taylor@taylorreed.example')
})

for (const title of [null, 'Director']) test(`#2251 retains employer evidence through a ${title ? 'titled' : 'roleless'} profile fallback`, () => {
  const own = 'https://north-university.example/team'
  const bio = 'https://directory.example/people/alex-ellis'
  const profile = 'https://www.linkedin.com/in/alex-ellis/'
  const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
  const candidate = { domain: 'north-university.example', person: 'Alex Ellis', title, person_source_url: bio, email: 'alex@west.example', email_source_url: own, linkedin_url: null }
  const page = { url: own, title: 'Our Team', page_age: null, text: 'Alex Ellis alex@west.example' }
  const biography = { url: bio, title: 'Directory', page_age: null, text: 'Alex Ellis is a Director at West Institute. alex@west.example' }
  const headline = title ? 'Alex Ellis - Director - North University | LinkedIn' : 'Alex Ellis - North University | LinkedIn'
  const linked = { url: profile, title: headline, search_title: headline, page_age: null, text: null }
  assert.equal(verifyContact(lead, candidate, new Map<string, SeenPage>([[own, page], [bio, biography], [profile, linked]])).email, null)
})

test('#2251 keeps an address outside an external section for a namesake', () => {
  const url = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: 'harbourhr.example', person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Taylor Reed', title: 'Owner', person_source_url: url, email: 'taylor@taylorreed.example', email_source_url: url, linkedin_url: null }
  const html = '<title>Harbour HR</title><h2>Our team</h2><p>Taylor Reed Owner taylor@taylorreed.example</p><h2>Partners</h2><p>Taylor Reed taylor@west.example</p>'
  const page = seenPage(url, { ...htmlToText(html), retrievedAt: 1 })
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, 'taylor@taylorreed.example')
})

test('#2251 keeps a buyer address when a namesake bio identifies another employer', () => {
  const url = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: 'harbourhr.example', person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Taylor Reed', title: 'Owner', person_source_url: url, email: 'taylor@taylorreed.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Harbour HR', page_age: null, text: 'Taylor Reed Owner taylor@taylorreed.example. Taylor Reed is Director at West Institute. taylor@west.example' }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, 'taylor@taylorreed.example')
})

test('#2251 a department after a role is not contrary employer evidence', () => {
  const url = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: 'harbourhr.example', person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Taylor Reed', title: 'Director', person_source_url: url, email: 'taylor@taylorreed.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Harbour HR', page_age: null, text: 'Taylor Reed is Director of Engineering. taylor@taylorreed.example' }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, 'taylor@taylorreed.example')
})

test('#2251 reads a complete speaker heading after malformed heading markup', () => {
  const html = '<h2>Program<h2>Speakers</h2><p>Alex Collins alexcollins@west-lab.example</p><h2>Travel</h2><p>Schedule and directions.</p>'
  const page = htmlToText(html)
  assert.deepEqual(page.heading_sections, [{ heading: 'Speakers', text: 'Alex Collins alexcollins@west-lab.example' }])
})

for (const title of [null, 'Chief Executive Officer']) {
  for (const mailDomain of ['westinstitute.example', 'mail.west.example']) {
    test(`#2251 rejects a corroborated employer domain ${mailDomain} with ${title ?? 'no proposed role'}`, () => {
      const url = 'https://north-university.example/team'
      const email = `alex@${mailDomain}`
      const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
      const candidate = { domain: 'north-university.example', person: 'Alex Ellis', title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
      const page = { url, title: 'Our Team', page_age: null, text: `Alex Ellis is Chief Executive Officer of West Institute. ${email}` }
      assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
    })
  }
}

for (const title of [null, 'Director']) test(`#2251 rejects a leading outside address before ${title ?? 'a roleless'} contact`, () => {
  const url = 'https://north-university.example/team'
  const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
  const candidate = { domain: 'north-university.example', person: 'Alex Ellis', title, person_source_url: url, email: 'alex@west.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text: 'alex@west.example Alex Ellis is Director at West Institute. Pat Hall Manager pat@other.example' }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

for (const title of [null, 'Chief Executive Officer']) test(`#2251 keeps the buyer legal-name variant with ${title ?? 'no proposed role'}`, () => {
  const url = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: 'harbourhr.example', person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Taylor Reed', title, person_source_url: url, email: 'taylor@taylorreed.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Harbour HR', page_age: null, text: 'Taylor Reed is Chief Executive Officer of Harbour HR LLC. taylor@taylorreed.example' }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, 'taylor@taylorreed.example')
})

for (const title of [null, 'Chief Executive Officer']) test(`#2251 refuses a distinct company with a similar legal name and ${title ?? 'no proposed role'}`, () => {
  const url = 'https://harbourhr.example/contact'
  const lead = { company: 'Harbour HR', domain: 'harbourhr.example', person: null } as never
  const candidate = { domain: 'harbourhr.example', person: 'Taylor Reed', title, person_source_url: url, email: 'taylor@harbourhrgroup.example', email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Harbour HR', page_age: null, text: 'Taylor Reed is Chief Executive Officer of Harbour HR Group LLC. taylor@harbourhrgroup.example' }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 refuses a cross-domain contact listed under a partner heading', () => {
  const url = 'https://north-university.example/conference'
  const lead = { company: 'North University', domain: 'north-university.example', person: null } as never
  const candidate = { domain: 'north-university.example', person: 'Alex Collins', title: null, person_source_url: url, email: 'alexcollins@west-lab.example', email_source_url: url, linkedin_url: null }
  const html = '<title>North University</title><h2>Partners</h2><p>Alex Collins alexcollins@west-lab.example</p>'
  const page = seenPage(url, { ...htmlToText(html), retrievedAt: 1 })
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

for (const title of [null, 'Director']) test(`#2251 rejects a different explicit legal form with ${title ?? 'no proposed role'}`, () => {
  const url = 'https://harbor-works.example/team', email = 'alex@outside.example'
  const lead = { company: 'Harbor Works LLC', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text: `Alex Ellis Director ${email}`, structured_contacts: [{ name: 'Alex Ellis', role: 'Director', employer: 'Harbor Works Inc', email }] }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 a partner heading explicitly identifying own staff retains a business address', () => {
  const url = 'https://harbor-works.example/team', address = 'alex@partner-service.example'
  const html = `<title>Harbor Works</title><h2>Our Partners — Our Staff</h2><p>Alex Ellis Director ${address}</p>`
  const source = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
  const lead = { company: 'Harbor Works', domain: candidate.domain, person: null } as never
  assert.equal(verifyContact(lead, candidate, new Map([[url, source]])).email, address)
  const external = html.replace('Our Partners — Our Staff', 'Our Partners — Speak with our staff')
  const externalPage = seenPage(url, { ...htmlToText(external, true), retrievedAt: 1 })
  assert.equal(verifyContact(lead, candidate, new Map([[url, externalPage]])).email, null)
})

test('#2251 a compact directory role names the outside employer even without a proposed title', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@west-institute.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: null, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis, Director at West Institute, ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

for (const [company, expected] of [['Harbor and Works', 'alex@harborandworks.example'], ['Harbor', null]] as const) test(`#2251 keeps the full employer name with a conjunction for ${company}`, () => {
  const url = 'https://harbor.example/team', email = 'alex@harborandworks.example'
  const lead = { company, domain: 'harbor.example', person: null } as never
  const candidate = { domain: 'harbor.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at Harbor and Works. ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, expected)
})

for (const structured of [false, true]) test(`#2251 treats Inc and Incorporated as the same employer in ${structured ? 'structured' : 'prose'} evidence`, () => {
  const url = 'https://harbor-works.example/team', email = 'alex@other.example'
  const lead = { company: 'Harbor Works Inc.', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: structured ? `Alex Ellis Director ${email}` : `Alex Ellis Director at Harbor Works Incorporated. ${email}`, ...(structured ? { structured_contacts: [{ name: 'Alex Ellis', role: 'Director', employer: 'Harbor Works Incorporated', email }] } : {}) }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, email)
})

test('#2251 own-staff exception applies to the buyer section, not another publisher', () => {
  const own = 'https://harbor-works.example/team', outside = 'https://publisher.example/partners', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: outside, email, email_source_url: own, linkedin_url: null }
  const ownPage = { url: own, title: 'Team', page_age: null, text: `Alex Ellis Director ${email}` }
  const publisher = seenPage(outside, { ...htmlToText(`<title>Our Partners — Our Staff</title><p>Alex Ellis Director ${email}</p>`, true), retrievedAt: 1 })
  assert.equal(verifyContact(lead, candidate, new Map([[own, ownPage], [outside, publisher]])).email, null)
})

test('#2251 a buyer staff subsection stays available within a partners section', () => {
  const own = 'https://harbor-works.example/team', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: own, email, email_source_url: own, linkedin_url: null }
  const staffPage = seenPage(own, { ...htmlToText(`<title>Team</title><h2>Partners</h2><h3>Our Staff</h3><p>Alex Ellis Director ${email}</p>`, true), retrievedAt: 1 })
  assert.equal(verifyContact(lead, candidate, new Map([[own, staffPage]])).email, email)
})

for (const format of ['markdown', 'html']) test(`#2251 enrichment keeps fetched ${format} speaker-section evidence for contact verification`, async () => {
  const { enrichLeads } = await import('../lib/discover/enrich.ts')
  const { sseEvents, sseResponse } = await import('./helpers/claude-sse.ts')
  const url = 'https://harbor-works.example/conference', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', signal: 'Conference', signal_date: null, evidence_url: url, evidence_quote: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: '' } as const
  const fetch: typeof globalThis.fetch = async () => sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [
    { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_fixture', content: { type: 'web_fetch_result', url, content: { title: 'Conference', source: { type: 'text', data: format === 'html' ? `<h1>Conference</h1><h2>Speakers</h2><p>Alex Ellis Director ${email}</p>` : `# Conference\n\n## Speakers\n\nAlex Ellis Director ${email}` } } } },
    { type: 'text', text: JSON.stringify({ domain: lead.domain, person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url }) },
  ], usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } } }))
  const result = await enrichLeads([lead], {}, { apiKey: 'fixture-only', fetch })
  assert.equal(result.accountingUncertain, false)
  assert.equal(result.leads[0].email, null)
})

test('#2251 a comma before an explicit different legal form does not hide the outside employer', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@other.example'
  const lead = { company: 'Harbor Works Inc.', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at Harbor Works, LLC. ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

for (const fetched of [false, true]) test(`#2251 first-pass ${fetched ? 'fetched' : 'seen'} source refuses a published outside-employer mailbox`, async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@westinstitute.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at West Institute ${email}` }
  const result = await checkEmailSource(lead, fetched ? [] : [page], async () => page)
  assert.equal(result.email, null)
})

for (const [email, expected] of [['alex@westinstitute.example', null], ['alex@consultant.example', 'alex@consultant.example']] as const) test(`#2251 associates a second affiliation with its mailbox ${email}`, () => {
  const url = 'https://harbor-works.example/team'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at Harbor Works and Advisor at West Institute ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, expected)
})

for (const [title, headings, expected] of [
  ['Team', '<h2>Our Staff</h2><h3>Speakers</h3>', null],
  ['Partners', '<h2>Our Staff</h2>', 'alex@other.example'],
] as const) test(`#2251 uses the specific section under ${title} for contact attribution`, () => {
  const url = 'https://harbor-works.example/team', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const source = seenPage(url, { ...htmlToText(`<title>${title}</title>${headings}<p>Alex Ellis Director ${email}</p>`, true), retrievedAt: 1 })
  assert.equal(verifyContact(lead, candidate, new Map([[url, source]])).email, expected)
})

test('#2251 enrichment decodes nonbreaking-space entities in fetched speaker headings', async () => {
  const { enrichLeads } = await import('../lib/discover/enrich.ts')
  const { sseEvents, sseResponse } = await import('./helpers/claude-sse.ts')
  const url = 'https://harbor-works.example/conference', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', signal: 'Conference', signal_date: null, evidence_url: url, evidence_quote: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: '' } as const
  const fetch: typeof globalThis.fetch = async () => sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [
    { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_fixture', content: { type: 'web_fetch_result', url, content: { title: 'Conference', source: { type: 'text', data: `<h1>Conference</h1><h2>Speakers&nbsp;</h2><p>Alex Ellis Director ${email}</p>` } } } },
    { type: 'text', text: JSON.stringify({ domain: lead.domain, person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url }) },
  ], usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } } }))
  const result = await enrichLeads([lead], {}, { apiKey: 'fixture-only', fetch })
  assert.equal(result.accountingUncertain, false)
  assert.equal(result.leads[0].email, null)
})

test('#2251 the first discovery lead check clears an outside-employer address', async () => {
  const { checkLead } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/news', email = 'alex@westinstitute.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', signal: 'Harbor Works opens a new office', signal_date: null, evidence_url: url, evidence_quote: 'Harbor Works opens a new office', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null, confidence: 'high', why: '' } as const
  const page = { url, title: 'Harbor Works', page_age: null, text: `Harbor Works opens a new office. Alex Ellis Director at West Institute ${email}` }
  const result = await checkLead(lead, [page])
  assert.equal(result.email, null)
  assert.equal(result.email_source_url, null)
})

for (const format of ['markdown', 'html']) test(`#2251 first discovery ${format} fetch keeps speaker section evidence`, async () => {
  const { discoverLeads } = await import('../lib/discover/agent.ts')
  const { checkLead } = await import('../lib/discover/check.ts')
  const { sseEvents, sseResponse } = await import('./helpers/claude-sse.ts')
  const url = 'https://harbor-works.example/conference', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', signal: 'Harbor Works hosts a conference', evidence_url: url, evidence_quote: 'Harbor Works hosts a conference', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url }
  const data = format === 'html' ? `<h1>Conference</h1><p>Harbor Works hosts a conference</p><h2>Speakers&nbsp;</h2><p>Alex Ellis Director ${email}</p>` : `# Conference\nHarbor Works hosts a conference\n## Speakers\nAlex Ellis Director ${email}`
  const fetch: typeof globalThis.fetch = async () => sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [
    { type: 'web_fetch_tool_result', tool_use_id: 'srvtoolu_fixture', content: { type: 'web_fetch_result', url, content: { title: 'Conference', source: { type: 'text', data } } } },
    { type: 'text', text: JSON.stringify({ leads: [lead] }) },
  ], usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 1 } } }))
  const discovered = await discoverLeads({ query: 'Find companies hosting conferences' }, { apiKey: 'fixture-only', fetch })
  assert.equal(discovered.leads.length, 1)
  assert.equal((await checkLead(discovered.leads[0], discovered.seen)).email, null)
})

test('#2251 a richer cited snapshot retains its speaker evidence', async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/conference', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url }
  const page = { url, title: 'Conference', page_age: null, text: `Alex Ellis Director ${email}` }
  const detailed = { ...page, heading_sections: [{ heading: 'Speakers', text: page.text }] }
  assert.equal((await checkEmailSource(lead, [page, detailed])).email, null)
})

for (const format of ['markdown', 'html']) test(`#2251 a ${format} speaker subheading remains bound to its mailbox`, async () => {
  const { markdownPlain, markdownSections } = await import('../lib/section-evidence.ts')
  const url = 'https://harbor-works.example/conference', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const markdown = `# Conference\n## Speakers\n### Alex Ellis\nDirector ${email}`
  const page = format === 'html' ? seenPage(url, { ...htmlToText(`<title>Conference</title><h2>Speakers</h2><h3>Alex Ellis</h3><p>Director ${email}</p>`, true), retrievedAt: 1 }) : { url, title: 'Conference', page_age: null, text: markdownPlain(markdown), heading_sections: markdownSections(markdown) }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

for (const wording of ['is Advisor at West Institute', 'is employed by West Institute', 'works at West Institute']) for (const [email, expected] of [['alex@harborworks.example', 'alex@harborworks.example'], ['alex@westinstitute.example', null]] as const) test(`#2251 a reversed affiliation ${wording} follows its corroborated mailbox ${email}`, () => {
  const url = 'https://harbor-works.example/team'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: null, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis ${wording} and Director at Harbor Works. ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, expected)
})

test('#2251 a proposed outside domain cannot bypass first-pass employer refusal', async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@westinstitute.example'
  const lead = { company: 'Harbor Works', domain: 'westinstitute.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url }
  const page = { url, title: 'Harbor Works Team', page_age: null, text: `Harbor Works Team. Alex Ellis Director at West Institute ${email}` }
  assert.equal((await checkEmailSource(lead, [page])).email, null)
})

for (const [email, expected] of [['alex@westinstitute.example', null], ['alex@harborworks.example', 'alex@harborworks.example']] as const) test(`#2251 a proposed later title preserves both affiliations for ${email}`, () => {
  const url = 'https://harbor-works.example/team'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis, Advisor at West Institute and Director at Harbor Works. ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, expected)
})

for (const format of ['markdown', 'html']) test(`#2251 a ${format} nested contact heading retains its speaker without crossing to another person`, async () => {
  const { markdownPlain, markdownSections } = await import('../lib/section-evidence.ts')
  const url = 'https://harbor-works.example/conference', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const markdown = `# Conference\n## Speakers\n### Alex Ellis\n#### Contact\nDirector ${email}\n### Morgan Vale\n#### Contact\nDirector morgan@elsewhere.example`
  const page = format === 'html' ? seenPage(url, { ...htmlToText(`<title>Conference</title><h2>Speakers</h2><h3>Alex Ellis</h3><h4>Contact</h4><p>Director ${email}</p><h3>Morgan Vale</h3><h4>Contact</h4><p>Director morgan@elsewhere.example</p>`, true), retrievedAt: 1 }) : { url, title: 'Conference', page_age: null, text: markdownPlain(markdown), heading_sections: markdownSections(markdown) }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
  const other = { ...candidate, email: 'morgan@elsewhere.example' }
  assert.equal(verifyContact(lead, other, new Map([[url, page]])).email, null)
})

test('#2251 Markdown speaker evidence preserves underscores in the published mailbox', async () => {
  const { markdownPlain, markdownSections } = await import('../lib/section-evidence.ts')
  const url = 'https://harbor-works.example/conference', email = 'alex_ellis@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const markdown = `# Conference\n## Speakers\n**Alex Ellis** Director ${email}`
  const page = { url, title: 'Conference', page_age: null, text: markdown, heading_sections: markdownSections(markdown) }
  assert.equal(markdownPlain(markdown).includes(email), true)
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 a proposed outside domain cannot bypass people-pass employer refusal', () => {
  const url = 'https://harbor-works.example/team', email = 'alexellis@westinstitute.example'
  const lead = { company: 'Harbor Works', domain: 'westinstitute.example', person: null } as never
  const candidate = { domain: 'westinstitute.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Harbor Works Team', page_age: null, text: `Harbor Works Team. Alex Ellis Director at West Institute ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 a nested staff contact stays available after an unrelated speaker section', async () => {
  const { markdownSections } = await import('../lib/section-evidence.ts')
  const url = 'https://harbor-works.example/team', email = 'alex_ellis@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const text = `# Harbor Works\n## Speakers\n### Morgan Vale\n#### Contact\nDirector morgan@elsewhere.example\n## Our Staff\n### Alex Ellis\n#### Contact\nDirector ${email}`
  const page = { url, title: 'Team', page_age: null, text, heading_sections: markdownSections(text) }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, email)
})
