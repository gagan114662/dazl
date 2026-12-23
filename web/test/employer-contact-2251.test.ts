import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { streamDiscoveryLeadProgress } from '../lib/scan/runner.ts'
import { verifyContact, mergeEnriched } from '../lib/discover/enrich.ts'
import { discoverContact, discoverEmailLabel } from '../lib/discover/card.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { verifyBuyerEvidence } from '../lib/search/hermes-verify.ts'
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

test('a mailbox printed in two staff articles and the footer is a company address, not either person’s', () => {
  const url = 'https://harbor-works.example/team'
  const address = 'alex@harbor-works.example'
  const html = `<title>Our people</title>
    <article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article>
    <article><h3>Casey Ward</h3><p>Manager</p><p>${address}</p></article>
    <footer><address>${address}</address></footer>`
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  for (const [person, title] of [['Alex Ellis', 'Director'], ['Casey Ward', 'Manager']]) {
    const lead = { company: 'Harbor Works', domain: 'harbor-works.example', person: null } as never
    const candidate = { domain: 'harbor-works.example', person, title, person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
    const result = verifyContact(lead, candidate, new Map([[url, page]])) as typeof candidate & { email_company_inbox?: boolean }
    assert.equal(result.email, address)
    assert.equal(result.email_company_inbox, true)
    const merged = mergeEnriched(lead, result)
    const label = discoverEmailLabel(merged.email!, merged.person, merged.title, merged.email_company_inbox)
    const display = { source_kind: 'discover', company_domain: merged.domain, name: person, signal: 'Harbor Works expanded its workshop.', source_url: url, enrichments: [
      { connector: 'discover', kind: 'person', value: `${person}, ${title}`, source_url: url },
      { connector: 'discover', kind: 'email', value: merged.email!, source_url: url, label },
    ] }
    assert.equal(discoverContact(display)?.companyInbox, true)
    assert.match(leadCardSummary(display as never).contactNoPerson ?? '', /company inbox/)
  }
})

test('a personal address repeated in one staff article and the footer stays personal', () => {
  const url = 'https://harbor-works.example/team'
  const address = 'alex@harbor-works.example'
  const html = `<article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article><footer>${address}</footer>`
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
  const result = verifyContact({ company: 'Harbor Works', domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]]))
  assert.equal(result.email, address)
  assert.notEqual(result.email_company_inbox, true)
})


test('a later shared-mailbox finding changes an already saved personal label to a company address', () => {
  const url = 'https://harbor-works.example/team', address = 'alex@harbor-works.example'
  const page = seenPage(url, { ...htmlToText(`<article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article><article><h3>Casey Ward</h3><p>Manager</p><p>${address}</p></article><footer>${address}</footer>`, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
  const checked = { ...candidate, company: 'Harbor Works', signal: 'Harbor Works expanded its workshop.', why: 'Harbor Works expanded its workshop.', evidence_url: url, evidence_quote: 'Harbor Works expanded its workshop.', confidence: 'medium', proof: 'confirmed', proof_read_by: 'dazl', signal_seen: true, quote_on_page: true, claim_lacks: [], date: null, date_source: null, date_on_page: false }
  const verified = verifyContact(checked as never, candidate, new Map([[url, page]]))
  const db = new Database(':memory:')
  try {
    migrateAllSqlite(db)
    db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query) VALUES('job-a','owner-a','Buyer search','offices','Oakville','running',1,'offices Oakville')").run()
    const job = { id: 'job-a', user_id: 'owner-a', attempts: 1, query: 'offices Oakville', icp: null, csv_domain: null }
    streamDiscoveryLeadProgress(db, job as never, checked as never)
    streamDiscoveryLeadProgress(db, job as never, { ...checked, ...verified } as never)
    const rows = db.prepare("SELECT connector,kind,value,source_url,label FROM lead_enrichments WHERE connector='discover' AND kind IN ('person','email')").all() as { connector: string; kind: string; value: string; source_url: string; label: string }[]
    const display = { source_kind: 'discover', company_domain: candidate.domain, name: candidate.person, signal: checked.signal, source_url: url, enrichments: rows }
    assert.equal(discoverContact(display)?.companyInbox, true)
    assert.match(leadCardSummary(display as never).contactNoPerson ?? '', /company inbox/)
  } finally { db.close() }
})


test('the buyer research verifier carries a shared company address without attributing it to a person', async () => {
  const url = 'https://harbor-works.example/team', address = 'alex@harbor-works.example'
  const page = seenPage(url, { ...htmlToText(`<article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article><article><h3>Casey Ward</h3><p>Manager</p><p>${address}</p></article><footer>${address}</footer>`, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Casey Ward', title: 'Manager', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
  const lead = { ...candidate, company: 'Harbor Works', signal: 'Harbor Works expanded its workshop.', why: 'Harbor Works expanded its workshop.', evidence_url: 'https://harbor-works.example/about', evidence_quote: null, confidence: 'medium', proof: 'confirmed', signal_seen: true }
  const result = await verifyBuyerEvidence(lead as never, [page], candidate)
  assert.equal(result.email, address)
  assert.equal(result.email_company_inbox, true)
})

test('shared classification requires different people, a footer and the buyer’s own site', () => {
  const site = 'https://harbor-works.example/team', address = 'alex@harbor-works.example'
  const first = `<article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article>`
  const other = `<article><h3>Casey Ward</h3><p>Manager</p><p>${address}</p></article>`
  const same = `<article><h3>Alex J Ellis</h3><p>Director</p><p>${address}</p></article>`
  for (const [url, html] of [[site, first + other], [site, first + same + `<footer>${address}</footer>`], ['https://directory.example/team', first + other + `<footer>${address}</footer>`]]) {
    const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
    const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
    const result = verifyContact({ company: 'Harbor Works', domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]]))
    assert.notEqual(result.email_company_inbox, true)
  }
})

test('enrichment retains a shared classification for the same previously found address', () => {
  const url = 'https://harbor-works.example/team', address = 'alex@harbor-works.example'
  const html = `<article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article><article><h3>Casey Ward</h3><p>Manager</p><p>${address}</p></article><footer>${address}</footer>`
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
  const lead = { ...candidate, company: 'Harbor Works' }
  const verified = verifyContact(lead as never, candidate, new Map([[url, page]]))
  const merged = mergeEnriched(lead as never, verified)
  assert.equal(merged.email_company_inbox, true)
  const differentSource = mergeEnriched({ ...lead, email_source_url: 'https://harbor-works.example/elsewhere' } as never, verified)
  assert.notEqual(differentSource.email_company_inbox, true)
})


test('a reused candidate cannot carry a company classification to an unproven address', () => {
  const url = 'https://harbor-works.example/team', address = 'alex@harbor-works.example'
  const html = `<article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article><footer>${address}</footer>`
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null, email_company_inbox: true }
  const verified = verifyContact({ company: 'Harbor Works', domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]]))
  assert.equal(verified.email, address)
  assert.notEqual(verified.email_company_inbox, true)
})


test('a hidden staff article cannot turn a personal mailbox into a company address', () => {
  const url = 'https://harbor-works.example/team', address = 'alex@harbor-works.example'
  const html = `<article><h3>Alex Ellis</h3><p>Director</p><p>${address}</p></article><div hidden><article><h3>Casey Ward</h3><p>Manager</p><p>${address}</p></article></div><footer>${address}</footer>`
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
  const verified = verifyContact({ company: 'Harbor Works', domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]]))
  assert.equal(verified.email, address)
  assert.notEqual(verified.email_company_inbox, true)
})

test('comma-separated staff headings still identify a shared company mailbox', () => {
  const url = 'https://harbor-works.example/team', address = 'alex@harbor-works.example'
  const html = `<article><h3>Alex Ellis, Director</h3><p>${address}</p></article><article><h3>Casey Ward, Manager</h3><p>${address}</p></article><footer>${address}</footer>`
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email: address, email_source_url: url, linkedin_url: null }
  const result = verifyContact({ company: 'Harbor Works', domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]]))
  assert.equal(result.email, address)
  assert.equal(result.email_company_inbox, true)
})

for (const title of [null, 'Director']) test(`#2251 rejects a different explicit legal form with ${title ?? 'no proposed role'}`, () => {
  const url = 'https://harbor-works.example/team', email = 'alex@outside.example'
  const lead = { company: 'Harbor Works LLC', domain: 'harbor-works.example', person: null } as never
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title, person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const page = { url, title: 'Our Team', page_age: null, text: `Alex Ellis Director ${email}`, structured_contacts: [{ name: 'Alex Ellis', role: 'Director', employer: 'Harbor Works Inc', email }] }
  assert.equal(verifyContact(lead, candidate, new Map([[url, page]])).email, null)
})

test('group-recipient links alone do not establish a shared company mailbox', () => {
  const url = 'https://harbor-works.example/team', email = 'alex@harbor-works.example'
  const link = `<a href="mailto:${email},casey@harbor-works.example">Email the team</a>`
  const html = `<article><h3>Alex Ellis</h3><p>Director</p>${link}</article><article><h3>Casey Ward</h3><p>Manager</p>${link}</article><footer>${link}</footer>`
  const page = seenPage(url, { ...htmlToText(html, true), retrievedAt: 1 })
  assert.equal(page.shared_company_emails?.length, 0)
  const candidate = { domain: 'harbor-works.example', person: 'Alex Ellis', title: 'Director', person_source_url: url, email, email_source_url: url, linkedin_url: null }
  const result = verifyContact({ company: 'Harbor Works', domain: candidate.domain, person: null } as never, candidate, new Map([[url, page]]))
  assert.equal(result.email, null)
  assert.notEqual(result.email_company_inbox, true)
})
