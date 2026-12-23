// #1710: the current composer run over leads and offers saved on dazl.ai. A posting saved as its bare title was called an "update",
// and notes a customer had typed for dazl under "What you sell" went into the email. Names and trades are replaced.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { composeDraftCopy } from '../lib/outreach/draft-copy.ts'

const lead = (over: Record<string, unknown> = {}) => ({
  name: 'Bea Ross', company: 'Cedar Studio', confidence: 65, signal: 'Office Care Specialist', signal_kind: null,
  event_date: '2025-10-30', event_date_proof: 'page_structured', evidence_excerpt: 'Office Care Specialist',
  source_url: 'https://cedar.example/careers/office-care-specialist', ...over,
})
const part = (i: number, over: Record<string, unknown>, offer: string, name = 'Northstar') => composeDraftCopy(lead(over), name, offer).body.split('\n\n')[i]
const opener = (over: Record<string, unknown> = {}) => part(1, over, 'HR software')
const pitch = (offer: string, name?: string) => part(2, { evidence_excerpt: null }, offer, name)

test('#1710 a posting saved as its bare title is called a posting, from the page it was read on', () => {
  const said = 'I saw your job posting for Office Care Specialist, dated October 30, 2025.'
  assert.equal(opener(), said)
  assert.equal(opener({ source_url: 'https://www.linkedin.com/jobs/view/office-care-specialist-at-cedar-studio-4499800056' }), said)
  assert.equal(opener({ source_url: 'https://jobs.lever.co/cedar/3f2b8c1e-1111-4222-8333-944455566677' }), said)
})

test('#1710 control: a page that is not that posting is not called one', () => {
  const update = 'I saw the October 30, 2025 update about Cedar Studio.'
  for (const over of [
    { source_url: 'https://cedar.example/news/office-care-specialist' }, { source_url: null }, { source_url: 'not a url' },
    { source_url: 'https://cedar.example/careers' }, { source_url: 'https://cedar.example/careers/warehouse-lead' },
    { evidence_excerpt: 'Open Roles', source_url: 'https://cedar.example/careers/open-roles' },
    { evidence_excerpt: 'Life at Cedar Studio', source_url: 'https://cedar.example/careers/life-at-cedar-studio' },
  ]) assert.equal(opener(over), update, JSON.stringify(over))
  assert.equal(opener({ signal_kind: 'expansion' }), 'I saw the October 30, 2025 news about Cedar Studio.')
})

test('#1710 notes for dazl in the offer never reach the prospect', () => {
  assert.equal(pitch('Custom desks for offices and venues. Not buyers: pubs, bars, cafes.'), 'At Northstar, we offer custom desks for offices and venues.')
  assert.equal(pitch('Window cleaning in Leeds, for property managers. No website yet.'), 'At Northstar, we offer window cleaning in Leeds, for property managers.')
  assert.equal(pitch('Managed IT services - we are an IT company in Leeds'), 'At Northstar, we offer managed IT services.')
  assert.equal(pitch('Northstar: a scheduling tool for clinics'), 'At Northstar, we offer a scheduling tool for clinics.')
  assert.equal(pitch('Northstar: residential and commercial window cleaning'), 'At Northstar, we offer residential and commercial window cleaning.')
  assert.equal(pitch('Northstar helps clinics find new patients'), 'At Northstar, we help clinics find new patients.')
  assert.equal(pitch('dazl helps businesses find customers', 'dazl'), 'We help businesses find customers.')
  // controls: a second sentence about the offer, and a label that names the service, stay
  assert.equal(pitch('Custom desks for offices. Delivery is included.'), 'At Northstar, we offer custom desks for offices. Delivery is included.')
  assert.equal(pitch('Marketing services: SEO, PPC and web design'), 'At Northstar, we offer marketing services: SEO, PPC and web design.')
})

test('#1710 an offer cut off in the middle ends at its last whole part', () => {
  assert.equal(pitch('a tool that finds buyers, shows dated proof with a named contact, and drafts the'), 'At Northstar, we offer a tool that finds buyers, shows dated proof with a named contact.')
  const long = 'Residential and commercial window cleaning in Leeds and the surrounding towns and villages, for property managers, commercial building owners and homeowners'
  assert.ok(long.length > 150)
  assert.equal(pitch(long.slice(0, 150)), 'At Northstar, we offer residential and commercial window cleaning in Leeds and the surrounding towns and villages, for property managers.')
  assert.equal(pitch('Scheduling software for the'), 'At Northstar, we offer scheduling software.')
})

test('#1710 a business says what it is, and one person speaks as one person', () => {
  assert.equal(pitch('Web design agency'), "At Northstar, we're a web design agency.")
  assert.equal(pitch('Managed IT services company in Leeds'), "At Northstar, we're a managed IT services company in Leeds.")
  assert.equal(pitch('IT company'), "At Northstar, we're an IT company.")
  assert.equal(pitch('A landscaping company'), "At Northstar, we're a landscaping company.")
  assert.equal(pitch('Design studio', 'dazl'), "We're a design studio.")
  assert.equal(pitch("I am a cook. I go to people's homes and cook for them"), "I am a cook. I go to people's homes and cook for them.")
  // controls: things that are offered
  assert.equal(pitch('Recruitment services for companies hiring engineers'), 'At Northstar, we offer recruitment services for companies hiring engineers.')
  assert.equal(pitch('Agency management software'), 'At Northstar, we offer agency management software.')
  assert.equal(pitch('Help your company hire'), 'At Northstar, we help your company hire.')
})
