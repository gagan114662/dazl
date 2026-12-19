// #1601 (seen on dazl.ai, 2026-12-19, on the Leads page of a finished search):
//   1. the header said "1 lead ready to contact" beside a filter reading "With contact 0 leads". The one lead's only
//      route was a LinkedIn profile. "Ready" has counted a LinkedIn route since 08e04d2b (discoverReady); the filter
//      counts a published email or a company phone. Each label now says what it counts.
//   2. the search's line at the top repeated a word of the saved search after a comma, and on another search showed
//      field labels. It is now one clean line, cut at a word, with the rest one click away.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { discoverHeat, discoverState, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { contactTotals } from '../app/app/leads/result-contacts.ts'
import { allProspects, filterProspects } from '../app/app/leads/leads-table-filter.ts'
import { readyRoutes, readyRoutesLine } from '../app/app/leads/ready-routes.ts'
import { searchLabel, SEARCH_LABEL_CHARS } from '../app/app/leads/search-label.ts'

const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
const day = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10)
const team = (id: string) => `https://${id}.example/our-team`
const base = (id: string) => ({ id: id.repeat(24), event_date: day, source_kind: 'discover', name: 'Jordan Fixture', company: `Fixture ${id}`, company_domain: `${id}.example`,
  signal: 'Fixture is opening a second office.', source_url: team(id), fit: 4, quarantined_at: null, review_reason: null })
const person = (id: string) => ({ connector: 'discover', kind: 'person', value: 'Jordan Fixture, Founder', label: 'named on a public page', source_url: team(id) })
const profile = { connector: 'discover', kind: 'linkedin', value: 'https://www.linkedin.com/in/jordan-fixture', label: 'linked from a public page', source_url: 'https://www.linkedin.com/in/jordan-fixture' }
const email = (id: string) => ({ connector: 'discover', kind: 'email', value: `jordan.fixture@${id}.example`, label: PAGE_PROVEN_EMAIL_LABEL, source_url: team(id), source_date: day })

const linkedinOnly = { ...base('a'), enrichments: [person('a'), profile] }
const withEmail = { ...base('b'), enrichments: [person('b'), email('b')] }
const noRoute = { ...base('c'), enrichments: [person('c')] }
const all = [linkedinOnly, withEmail, noRoute] as never[]

// The table's own projection: the contact the row shows is what the filter counts.
function pills(leads: never[]) {
  const totals = contactTotals(leads)
  const rows = (leads as { id: string; company: string }[]).map(l => ({ c: { company: l.company }, person: null, contact: totals.byLead.get(l.id) }))
  return filterProspects(rows, allProspects).counts
}

test('#1601 the three leads are what they say: ready on LinkedIn, ready by email, no route', () => {
  assert.equal(discoverState(linkedinOnly as never), 'ready_linkedin')
  assert.equal(discoverState(withEmail as never), 'ready_email')
  assert.equal(discoverState(noRoute as never), 'no_contact')
  assert.deepEqual(all.map(l => discoverHeat(l) !== null), [true, true, false], 'the header rule is unchanged')
})

test('#1601 the header count says how its leads are reached, and the filter is named for what it counts', () => {
  const routes = readyRoutes(all)
  assert.deepEqual(routes, { ready: 2, email: 1, linkedin: 1, request: 0 })
  assert.equal(readyRoutesLine(routes), '1 by verified work email · 1 on LinkedIn (no email or phone published)')
  // the filter still counts a published email or a company phone, as before: only the email lead
  assert.deepEqual(pills(all), { all: 3, contact: 1, email: 1, phone: 0 })
  const table = read('app/app/leads/leads-table.tsx')
  assert.match(table, /\['contact', 'Email or phone'\]/)
  assert.doesNotMatch(table, /With contact/)
})

test('#1601 a search whose one ready lead is on LinkedIn: 1 ready, said to be on LinkedIn, beside "Email or phone 0"', () => {
  const routes = readyRoutes([linkedinOnly] as never[])
  assert.equal(routes.ready, 1)
  assert.equal(readyRoutesLine(routes), '1 on LinkedIn (no email or phone published)')
  assert.equal(pills([linkedinOnly] as never[]).contact, 0)
})

test('#1601 every ready lead by email: nothing to add beside the count; a rejected lead is not counted', () => {
  assert.equal(readyRoutesLine(readyRoutes([withEmail] as never[])), null)
  assert.equal(readyRoutes([{ ...linkedinOnly, quarantined_at: 1 }] as never[]).ready, 0)
})

test('#1601 the page renders the one count from the same rule and the routes under it', () => {
  const page = read('app/app/leads/leads-client.tsx')
  assert.match(page, /const readyToContact = routes\.ready\b/)
  assert.match(page, /data-testid="lead-ready-routes"/)
})

// ---- the search's line ----

test('#1601 a place mentioned twice is said once', () => {
  assert.deepEqual(searchLabel('dental practices in Austin, Austin, Texas'), { text: 'dental practices in Austin, Texas', full: null })
  assert.equal(searchLabel('roofing contractors in Denver, Colorado in Denver, Colorado').text, 'roofing contractors in Denver, Colorado')
  assert.equal(searchLabel('Roofing contractors in Denver, Colorado, denver,  colorado').text, 'Roofing contractors in Denver, Colorado')
  // two different places that share a word are both kept
  assert.equal(searchLabel('finance leads in Portland, Oregon and Portland, Maine').text, 'finance leads in Portland, Oregon and Portland, Maine')
})

test('#1601 generated profile text (production wording): no dangling repeat after the last comma', () => {
  const saved = 'small marketing agencies and marketing agency owners handling their own finances in marketing, advertising and creative services, small'
  assert.deepEqual(searchLabel(saved), { text: 'small marketing agencies and marketing agency owners handling their own finances in marketing, advertising and creative services', full: null })
})

test('#1601 a long request is cut at a word with an ellipsis, and the whole request stays available', () => {
  const request = 'Founders and operations leads at independent veterinary clinics with two to five locations that announced a new site, a new practice manager or a move to new booking software in the last ninety days, anywhere in the north of England or southern Scotland'
  const { text, full } = searchLabel(request)
  assert.ok(text.length <= SEARCH_LABEL_CHARS + 1, `${text.length} characters`)
  assert.ok(text.endsWith('…'))
  const kept = text.slice(0, -1)
  assert.ok(request.startsWith(kept), 'the person\'s own words, unchanged')
  assert.equal(request[kept.length], ' ', 'cut between words, never inside one')
  assert.doesNotMatch(kept, /[,;:.\s]$/)
  assert.equal(full, request)
  // a short request is shown as written, with nothing to expand
  assert.deepEqual(searchLabel('  Dental practice owners in Ohio\n opening a new location '), { text: 'Dental practice owners in Ohio opening a new location', full: null })
})

test('#1601 the reviewed filters of a first search are not in the line; they are in the full text', () => {
  const brief = 'Owners of small accounting firms in Leeds. Signs to look for: hiring a bookkeeper; opening a second office. Skip: franchises'
  assert.deepEqual(searchLabel(brief), { text: 'Owners of small accounting firms in Leeds', full: 'Owners of small accounting firms in Leeds. Signs to look for: hiring a bookkeeper; opening a second office. Skip: franchises' })
})

test('#1601 field labels are never shown: the request is the line, else the saved profile, else the values', () => {
  const fields = 'Seller offer: Bookkeeping for creative agencies. Signal focus: hiring a first finance manager'
  const fromProfile = searchLabel(fields, { summary: 'Owners of creative agencies doing their own books' })
  assert.deepEqual(fromProfile, { text: 'Owners of creative agencies doing their own books', full: null })
  assert.equal(searchLabel(fields, { summary: 'Owners of creative agencies', request: 'Owners of creative agencies doing their own books in Leeds' }).text, 'Owners of creative agencies doing their own books in Leeds')
  assert.equal(searchLabel(fields).text, 'Bookkeeping for creative agencies; hiring a first finance manager')
  const withRequest = searchLabel('Seller offer: Bookkeeping for creative agencies\nPlay request: creative agencies in Leeds hiring a finance manager\nwhere: Leeds; Bradford')
  assert.equal(withRequest.text, 'creative agencies in Leeds hiring a finance manager')
  for (const shown of [fromProfile, searchLabel(fields), withRequest]) assert.doesNotMatch(`${shown.text} ${shown.full ?? ''}`, /Seller offer|Signal focus|Play request|where:/)
})

test('#1601 a colon in the person\'s own sentence is not a field label', () => {
  assert.equal(searchLabel('Dentists in Ohio: hiring now').text, 'Dentists in Ohio: hiring now')
  assert.equal(searchLabel('Clinics using https://booking.example: switching soon').text, 'Clinics using https://booking.example: switching soon')
  assert.deepEqual(searchLabel(''), { text: '', full: null })
})

test('#1601 the page shows the clean line and offers the rest by keyboard', () => {
  const page = read('app/app/leads/leads-client.tsx')
  assert.match(page, /searchLabel\(/)
  assert.doesNotMatch(page, /<span>Search<\/span> \{audience\}/)
  assert.match(page, /aria-expanded=\{/)
})
