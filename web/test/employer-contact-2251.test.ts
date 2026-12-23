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
