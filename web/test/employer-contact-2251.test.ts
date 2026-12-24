import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyContact } from '../lib/discover/enrich.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { readThroughPublicReader } from '../lib/search/public-reader.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// #2251: anonymised public team-page wording.
const url = 'https://north-university.example/our-team/'
const text = 'Alex M. Ellis is a Senior Staff Scientist at the West Institute. Email: aellis@west.example'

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
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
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

test('#2251 the first discovery source refuses an address explicitly tied to another employer', async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@westinstitute.example'
  const lead = { company: 'Harbor Works', person: 'Alex Ellis', title: 'Director', email, email_source_url: url }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at West Institute ${email}` }
  assert.equal((await checkEmailSource(lead, [page])).email, null)
})

test('#2251 a neighboring person at another employer does not veto the buyer mailbox', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@consultant.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director ${email}. Morgan Vale is Director at West Institute morgan@west.example` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, email)
})

for (const heading of ['Partners', 'Clients', 'Speakers']) test(`#2251 a direct ${heading.toLowerCase()} listing does not supply the buyer email`, () => {
  const url = 'https://harbor-works.example/event', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const lined = `${heading}\nAlex Ellis Director ${email}`
  const page = { url, title: 'Event', page_age: null, text: lined.replace(/\n/g, ' '), lined }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 a buyer name printed with a suffix retains its cross-domain mailbox', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@consultant.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at Harbor Works LLC ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, email)
})

for (const heading of ['Partners', 'Clients', 'Speakers']) test(`#2251 the first direct HTML read preserves a ${heading.toLowerCase()} heading`, async () => {
  const { checkLead } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/event', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', signal: 'Harbor Works hosts an event', signal_date: null, evidence_url: url, evidence_quote: 'Harbor Works hosts an event', person: 'Alex Ellis', title: 'Director', person_source_url: url, linkedin_url: null, email, email_source_url: url, confidence: 'high', why: '' } as const
  const html = `<title>Event</title><p>Harbor Works hosts an event</p><h2>${heading}</h2><p>Alex Ellis Director ${email}</p>`
  const fetch: typeof globalThis.fetch = async () => new Response(html, { status: 200 })
  assert.equal((await checkLead(lead, [], fetch)).email, null)
})

for (const title of [null, 'Director']) test(`#2251 an unverified outside domain cannot bypass the ${title ?? 'roleless'} people-pass refusal`, () => {
  const url = 'https://west.example/team', email = 'alex@west.example'
  const lead = { company: 'Harbor Works', domain: 'west.example', person: null } as never
  const candidate = { domain: 'west.example', person: 'Alex Ellis', title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at West Institute ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

for (const structured of [false, true]) test(`#2251 a different named legal entity is refused in ${structured ? 'structured' : 'prose'} evidence`, async () => {
  const url = 'https://harbor-works.example/team', email = 'alex@consultant.example'
  const lead = { company: 'Harbor Works Inc', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: structured ? `Alex Ellis Director ${email}` : `Alex Ellis Director at Harbor Works, LLC ${email}`, ...(structured ? { structured_contacts: [{ name: 'Alex Ellis', role: 'Director', employer: 'Harbor Works Inc Group', email }] } : {}) }
  if (structured) {
    const { checkEmailSource } = await import('../lib/discover/check.ts')
    assert.equal((await checkEmailSource({ ...candidate, company: 'Harbor Works Inc' }, [page])).email, null)
  } else assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

for (const firstPass of [false, true]) test(`#2251 a former employer does not veto a buyer mailbox in the ${firstPass ? 'first' : 'people'} pass`, async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@consultant.example'
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis former Director at West Institute ${email}` }
  if (firstPass) assert.equal((await checkEmailSource({ ...candidate, company: 'Harbor Works' }, [page])).email, email)
  else assert.equal(verifyContact({ company: 'Harbor Works', domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]])).email, email)
})

test('#2251 a different employer containing the buyer name cannot supply the email', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@other.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at Harbor Works Group ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 a verified buyer domain still keeps its own mailbox despite an outside role', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@harbor-works.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Harbor Works team. Alex Ellis Director at West Institute ${email}`, structured_contacts: [{ name: 'Alex Ellis', role: 'Director', employer: 'West Institute', email }] }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, email)
})

test('#2251 equivalent stated legal forms retain the buyer mailbox', async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@consultant.example'
  const candidate = { company: 'Harbor Works Inc', domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at Harbor Works Incorporated ${email}` }
  assert.equal((await checkEmailSource(candidate, [page])).email, email)
})

// The owner asked to retain these role, office, trade-name and parent-company wordings. The agent brokerage wording
// is kept only with a sourced affiliation, as the owner chose in review.
for (const item of [
  { label: 'region', company: 'Harbor Works', role: 'Regional Manager', wording: 'Regional Manager for Western Canada', email: 'alex@western.example' },
  { label: 'product', company: 'Harbor Works', role: 'Account Manager', wording: 'Account Manager for Commercial Roofing', email: 'alex@commercial.example' },
  { label: 'office', company: 'Harbor Works', role: 'Office Manager', wording: 'Office Manager at Head Office', email: 'alex@head.example' },
  { label: 'branch', company: 'Harbor Works', role: 'Service Manager', wording: 'Service Manager for the Mapleton branch', email: 'alex@mapleton.example' },
  { label: 'trade name', company: 'Harbor Works', role: 'General Manager', wording: 'General Manager at Harbor', email: 'alex@consultant.example' },
  { label: 'parent company', company: 'Harbor Works', role: 'Director', wording: 'Director with the parent company Harbor Group', email: 'alex@consultant.example' },
]) test(`#2251 retains the owner's ${item.label} wording`, async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const domain = 'harbor-works.example', url = `https://${domain}/team`
  const lead = { company: item.company, domain, person: null } as never
  const candidate = { domain, person: 'Alex Ellis', title: item.role, person_source_url: url, email: item.email, email_source_url: url, linkedin_url: null }
  const page = { url, title: item.company, page_age: null, text: `${item.company}. Alex Ellis ${item.wording} ${item.email}` }
  assert.equal((await checkEmailSource({ ...candidate, company: item.company }, [page])).email, item.email)
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, item.email)
})

for (const title of [null, 'Director']) test(`#2251 a buyer mention does not verify an outside domain in the ${title ?? 'roleless'} path`, () => {
  const url = 'https://west.example/team', email = 'alex@west.example'
  const lead = { company: 'Harbor Works', domain: 'west.example', person: null } as never
  const candidate = { domain: 'west.example', person: 'Alex Ellis', title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'West Institute', page_age: null, text: `West Institute partners with Harbor Works. Alex Ellis Director at West Institute ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('#2251 the first direct HTML read carries structured employer evidence', async () => {
  const { checkLead } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@west.example'
  const lead = { company: 'Harbor Works', domain: 'harbor-works.example', signal: 'Harbor Works hosts an event', signal_date: null, evidence_url: url, evidence_quote: 'Harbor Works hosts an event', person: 'Alex Ellis', title: 'Director', person_source_url: url, linkedin_url: null, email, email_source_url: url, confidence: 'high', why: '' } as const
  const html = `<title>Team</title><p>Harbor Works hosts an event</p><p>Alex Ellis Director ${email}</p><script type="application/ld+json">{"@type":"Person","name":"Alex Ellis","email":"${email}","jobTitle":"Director","worksFor":{"@type":"Organization","name":"West Institute"}}</script>`
  const fetch: typeof globalThis.fetch = async () => new Response(html, { status: 200 })
  assert.equal((await checkLead(lead, [], fetch)).email, null)
})

for (const relation of ['brokerage', 'parent']) test(`#2251 same-page structured evidence retains an explicitly related ${relation} address`, async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const company = relation === 'brokerage' ? 'Alex Ellis Realty' : 'Harbor Works'
  const employer = relation === 'brokerage' ? 'Alder Brokerage' : 'Harbor Group'
  const domain = relation === 'brokerage' ? 'alexellis.example' : 'harbor-works.example'
  const url = `https://${domain}/team`, email = 'alex@outside.example'
  const candidate = { domain, person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: relation === 'brokerage' ? 'Contact' : company, page_age: null, text: `${company} is affiliated with ${employer}. Alex Ellis Director ${email}`, structured_contacts: [{ name: 'Alex Ellis', role: 'Director', employer, email }] }
  assert.equal((await checkEmailSource({ ...candidate, company }, [page])).email, email)
  assert.equal(verifyContact({ company, domain, person: null } as never, candidate, new Map([[url, page]])).email, email)
})

// The owner chose in review that a named agent's site keeps an outside mailbox only when the source states the
// affiliation; a similar role or a generic business word is not that evidence.
for (const job of [
  { title: 'Senior Staff Scientist', wording: 'Senior Staff Scientist at West Institute', employer: 'West Institute', email: 'alex@west.example' },
  { title: 'Real Estate Director', wording: 'Real Estate Director at Alder Services', employer: 'Alder Services', email: 'alex@alder.example' },
  { title: 'Realtor', wording: 'Realtor with Alder Brokerage', employer: 'Alder Brokerage', email: 'alex@alder.example' },
]) for (const structured of [false, true]) test(`#2251 a named agent website without a stated affiliation omits the ${job.wording} address in ${structured ? 'structured' : 'prose'} evidence`, async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://alexellis.example/team', company = 'Alex Ellis Realty', { email } = job
  const candidate = { domain: 'alexellis.example', person: 'Alex Ellis', title: job.title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Contact', page_age: null, text: `${company}. Alex Ellis ${job.wording} ${email}`, ...(structured ? { structured_contacts: [{ name: 'Alex Ellis', role: job.title, employer: job.employer, email }] } : {}) }
  assert.equal((await checkEmailSource({ ...candidate, company }, [page])).email, null)
  assert.equal(verifyContact({ company, domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]])).email, null)
})

test('#2251 a named agent website keeps the brokerage address when the page states the affiliation', async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://alexellis.example/team', company = 'Alex Ellis Realty', email = 'alex@alder.example'
  const candidate = { domain: 'alexellis.example', person: 'Alex Ellis', title: 'Realtor', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Contact', page_age: null, text: `${company} is affiliated with Alder Brokerage. Alex Ellis Realtor with Alder Brokerage ${email}` }
  assert.equal((await checkEmailSource({ ...candidate, company }, [page])).email, email)
  assert.equal(verifyContact({ company, domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]])).email, email)
})

test('#2251 for inside an employer name is not a role-scope connector', async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@west.example', company = 'Harbor Works'
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Alex Ellis Director at West Institute for Applied Science ${email}` }
  assert.equal((await checkEmailSource({ ...candidate, company }, [page])).email, null)
  assert.equal(verifyContact({ company, domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]])).email, null)
})

for (const firstPass of [false, true]) test(`#2251 formerly worked does not veto a buyer mailbox in the ${firstPass ? 'first' : 'people'} path`, async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const url = 'https://harbor-works.example/team', email = 'alex@consultant.example', company = 'Harbor Works'
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: null, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Team', page_age: null, text: `Harbor Works. Alex Ellis formerly worked at West Institute ${email}` }
  if (firstPass) assert.equal((await checkEmailSource({ ...candidate, company }, [page])).email, email)
  else assert.equal(verifyContact({ company, domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]])).email, email)
})

test('#2251 structured records retain the owner\'s parent-company wording', async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const company = 'Harbor Works', employer = 'Harbor Group', domain = 'harbor-works.example'
  const url = `https://${domain}/team`, email = 'alex@harbor-group.example', title = 'Director'
  const candidate = { domain, person: 'Alex Ellis', title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Contact', page_age: null, text: `${company}. Alex Ellis Director with the parent company ${employer} ${email}`, structured_contacts: [{ name: 'Alex Ellis', role: title, employer, email }] }
  assert.equal((await checkEmailSource({ ...candidate, company }, [page])).email, email)
  assert.equal(verifyContact({ company, domain, person: null } as never, candidate, new Map([[url, page]])).email, email)
})

for (const structured of [false, true]) test(`#2251 a supplier parent mention cannot exempt an outside ${structured ? 'structured' : 'prose'} employer`, async () => {
  const { checkEmailSource } = await import('../lib/discover/check.ts')
  const company = 'Harbor Works', url = 'https://harbor-works.example/team', email = 'alex@west.example'
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: company, page_age: null, text: `${company} uses a supplier whose parent company West Group provides support. Alex Ellis Director at West Group ${email}`, ...(structured ? { structured_contacts: [{ name: 'Alex Ellis', role: candidate.title, employer: 'West Group', email }] } : {}) }
  assert.equal((await checkEmailSource({ ...candidate, company }, [page])).email, null)
  assert.equal(verifyContact({ company, domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]])).email, null)
})

for (const title of [null, 'Director']) test(`#2251 an outside profile title cannot establish the buyer domain for the ${title ?? 'roleless'} path`, () => {
  const url = 'https://west.example/team', email = 'alex@west.example'
  const lead = { company: 'Harbor Works', domain: 'west.example', person: null } as never
  const candidate = { domain: 'west.example', person: 'Alex Ellis', title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Harbor Works', page_age: null, text: `West Institute partner Harbor Works. Alex Ellis Director at West Institute ${email}` }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})
