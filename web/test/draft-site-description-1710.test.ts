// #1710, what still failed on dazl.ai release c4afed8e (a new customer's first search, 2026-12-23, #2259): the search asked for a kind
// of company, not an event, so its Ready leads were Ready as profile fits, and the saved lines were mostly the companies' own websites
// saying what they are or do ("X has been serving the town for over 70 years", "We are an electrical company from <town>"). The draft
// writer gave all 18 shown leads "I came across X and thought it was worth writing directly", which says nothing about the company. The
// lines below are written in those leads' shapes; no company, person, place or address in them comes from a lead.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { composeDraftCopy } from '../lib/outreach/draft-copy.ts'
import { addEnrichment } from '../lib/connectors/store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createDraft } from '../lib/outreach/service.ts'

const offer = 'We do bookkeeping and payroll for small design studios.'
const draft = (evidence_excerpt: string, over: Record<string, unknown> = {}) => composeDraftCopy({
  name: 'Dana Ruiz', company: 'Cedar Studio', signal: evidence_excerpt, evidence_excerpt, confidence: 65,
  source_url: 'https://www.cedar.example/about', company_domain: 'cedar.example', ...over,
}, 'Tally Books', offer).body
const opener = (line: string, over: Record<string, unknown> = {}) => draft(line, over).split('\n\n')[1]
const neutral = 'I came across Cedar Studio and thought it was worth writing directly.'

test("#1710 what the company's own site says it is or does opens the email, as what its site says", () => {
  for (const [line, told] of [
    ['Cedar Studio has been serving the town for over 70 years.', 'Cedar Studio has been serving the town for over 70 years'],
    ['Cedar Studio is a family-owned and operated company proudly serving three towns.', 'Cedar Studio is a family-owned and operated company proudly serving three towns'],
    ['Cedar Studio Ltd. is a locally owned design business since 2010.', 'Cedar Studio Ltd. is a locally owned design business since 2010'],
    ['Cedar Studio Inc. is the name homeowners turn to for design work in town.', 'Cedar Studio Inc. is the name homeowners turn to for design work in town'],
    ['Cedar Studio is based in Leeds and specializes in kitchens, bathrooms and repairs.', 'Cedar Studio is based in Leeds and specializes in kitchens, bathrooms and repairs'],
    ['Cedar Studio offers reliable and respectful service across three towns.', 'Cedar Studio offers reliable and respectful service across three towns'],
    ['Cedar Studio is owned and managed by a designer with over 30 years of experience.', 'Cedar Studio is owned and managed by a designer with over 30 years of experience'],
    ['We are a design company from Leeds.', 'you are a design company from Leeds'],
    ['We are licensed designers who deliver good service to our customers.', 'you are licensed designers who deliver good service to your customers'],
    ['We design and build kitchens for homes across three towns.', 'you design and build kitchens for homes across three towns'],
    ['The company has been serving the town for over 70 years.', 'the company has been serving the town for over 70 years'],
  ]) assert.equal(opener(line), `I saw on your site that ${told}.`, line)
  // a name written with "&", and its short form in brackets after it
  const pine = { company: 'Cedar & Pine Studio' }
  for (const line of ['Cedar & Pine Studio Inc. is the name homeowners turn to for design work in town.', 'Cedar & Pine Studio Ltd. (CPS) has been serving the town for almost 60 years.'])
    assert.equal(opener(line, pine), `I saw on your site that ${line}`, line)
  assert.equal(opener('Cedar & Pine Studio opened a second office in Leeds.', pine), 'I saw Cedar & Pine Studio opened a second office in Leeds.')
  // the rest of the email is unchanged
  const body = draft('Cedar Studio has been serving the town for over 70 years.')
  assert.equal(body.split('\n\n')[2], 'At Tally Books, we do bookkeeping and payroll for small design studios.')
  assert.equal(body.split('\n\n')[3], 'Open to a quick chat?')
})

test("#1710 a description is told back only from the company's own site, whole and in its own voice, never a boast, a wish, bad news or a customer's words", () => {
  const line = 'Cedar Studio has been serving the town for over 70 years.'
  // on another site, or with no site of its own, the description would read as news about the company
  assert.equal(opener(line, { source_url: 'https://directory.example/cedar-studio' }), neutral)
  assert.equal(opener(line, { company_domain: null }), neutral)
  assert.equal(opener(line, { review_reason: 'source_review_required' }), neutral)
  for (const line of [
    'About Cedar Studio - Your Trusted Designers Since 2017',
    'Cedar Studio is the leading design studio in town.',
    'Cedar Studio is the best design studio in town.',
    'Cedar Studio is an award-winning studio serving three towns.',
    'Cedar Studio is not taking new clients this year.',
    'Cedar Studio has been serving the town for over',
    'Since 1988, Cedar Studio Inc.',
    'Dana Ruiz – Owner of Cedar Studio for over 20 years, Dana holds a design licence.',
    'Our team of designers will make your home feel brand new.',
    'Cedar Studio is a design firm that keeps changing the town with our people.',
    'Licensed designers serving the town since 2019.',
    "We're looking forward to another busy year.",
    'We strive to be the design studio of choice.',
    'We are so happy with our new office.',
    'We help you open on time.',
    'Cedar Studio services include kitchens and bathrooms.',
    'Cedar Studio: kitchens, bathrooms and repairs.',
    'Cedar Studio is a design firm. Call today for a free quote.',
    'Is Cedar Studio the right studio for your kitchen?',
    'Cedar Studio is in administration and has stopped trading.',
    // what it wants, believes or feels, in either voice
    'Cedar Studio believes every home deserves good design.',
    'Cedar Studio truly loves working with small brands.',
    'Cedar Studio takes great pride in every kitchen it designs.',
    'Cedar Studio is so proud to serve three towns.',
    'We are so proud to serve three towns.',
    "We're excited to welcome new clients this year.",
    // a boast without a boasting word
    'Cedar Studio is the only studio in town with its own print room.',
    'Cedar Studio is one of the oldest design studios in town.',
    'Cedar Studio is one of the most trusted names in design.',
    // selling up, retiring or owing money
    'Cedar Studio is for sale as its owners plan to retire.',
    'Cedar Studio still owes money to most of its suppliers.',
    'Cedar Studio has served the town for 70 years and is now retiring.',
    'We are retiring after forty years in the town.',
    // more of what it wants, promises or feels
    'Cedar Studio strives to be the design studio of choice in town.',
    'Cedar Studio is committed to providing honest work.',
    'Cedar Studio prides itself on honest work.',
    'Cedar Studio guarantees every kitchen it designs.',
    'Cedar Studio hopes to open a second studio next year.',
    'We will make the whole process easy.',
    'We have always believed in honest work.',
    "We've always strived to do honest work.",
    // more boasts
    'Cedar Studio is the friendliest design studio in the county.',
    'Cedar Studio is renowned for its superior work.',
    // a customer's words on the company's site, in the same first person
    'We used Cedar Studio for our bathroom remodel last spring.',
    'We moved into our new home in March after the work was done.',
    'We trust Cedar Studio with every job in our home.',
    // a plural noun after the name is not what the company does
    'Cedar Studio prices start at a fair rate for every home.',
    'Cedar Studio hours are Monday to Friday, 9am to 5pm.',
    'Cedar Studio reviews are glowing from homeowners in town.',
    // pieces of a page joined into one line
    'Cedar Studio is a family-owned business … proudly serving three towns.',
    'Cedar Studio is a family-owned business ... proudly serving three towns.',
  ]) assert.equal(opener(line), neutral, line)
  // "Cedar & Pine" may be two companies when the lead's own name has no "&"
  const pine = 'I came across Cedar Pine and thought it was worth writing directly.'
  assert.equal(opener('Cedar & Pine Design has been serving the town for over 70 years.', { company: 'Cedar Pine' }), pine)
  assert.equal(opener('Cedar & Pine opened a joint office in Leeds.', { company: 'Cedar Pine' }), pine)
})

test("#1710 when the saved line has nothing to tell back, the qualify step's checked sentence from the company's own site opens the email", () => {
  const fit = { fit_quote: 'Cedar Studio offers reliable, transparent and respectful service across three towns.', fit_url: 'https://cedar.example/' }
  const heading = 'About Cedar Studio - Your Trusted Designers Since 2017'
  assert.equal(opener(heading, fit), 'I saw on your site that Cedar Studio offers reliable, transparent and respectful service across three towns.')
  assert.equal(opener(heading, { fit_quote: 'We are licensed designers who deliver good service to our customers.', fit_url: 'https://www.cedar.example/team' }),
    'I saw on your site that you are licensed designers who deliver good service to your customers.')
  // the saved line comes first when it can be told back
  assert.equal(opener('Cedar Studio has been serving the town for over 70 years.', fit), 'I saw on your site that Cedar Studio has been serving the town for over 70 years.')
  // a sentence read on another site, cut off where it was stored, or without its subject is not told back
  assert.equal(opener(heading, { ...fit, fit_url: 'https://directory.example/cedar-studio' }), neutral)
  assert.equal(opener(heading, { ...fit, fit_quote: 'Cedar Studio offers reliable, transparent and respectful service across' }), neutral)
  assert.equal(opener(heading, { ...fit, fit_quote: 'is the name homeowners turn to for design work in town.' }), neutral)
  assert.equal(opener(heading, { ...fit, fit_quote: 'We used Cedar Studio for our office refit and the work was done on time.' }), neutral)
  // nor when the lead's own proof is unchecked, or its saved line is bad news
  assert.equal(opener(heading, { ...fit, review_reason: 'source_review_required' }), neutral)
  assert.equal(opener(heading, { ...fit, confidence: null }), neutral)
  assert.equal(opener('Cedar Studio is closing its Leeds office.', fit), neutral)
  // an event or a posting keeps its own opener
  assert.equal(opener('Cedar Studio opened a second office in Leeds.', fit), 'I saw Cedar Studio opened a second office in Leeds.')
  assert.equal(opener('Senior Designer', { ...fit, signal_kind: 'hiring', source_url: 'https://www.cedar.example/careers/senior-designer' }), 'I saw your job posting for Senior Designer.')
})

test('#1710 a Ready profile-fit lead is drafted with the sentence the qualify step read on its own site', () => {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  const tenant = 'profile-fit-draft', scan = 'b'.repeat(24), lead = 'c'.repeat(24)
  // a search for a kind of company, with no event or time window in it
  db.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, seller, offer)
    VALUES (?, ?, 'Tally Books', 'services', '-', 'Small design studios in Leeds', 'running', 'Tally Books', ?)`).run(scan, tenant, offer)
  db.prepare(`INSERT INTO leads (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt, date_status, source_kind, score, confidence, fit, intent)
    VALUES (?, ?, 'Dana Ruiz', 'Cedar Studio', 'cedar.example', ?, 'https://cedar.example/about-us', ?, 'undated', 'discover', 65, 65, 4, 3)`)
    .run(lead, scan, 'About Cedar Studio - Your Trusted Designers Since 2017', 'About Cedar Studio - Your Trusted Designers Since 2017')
  const enrich = (kind: string, value: string, source_url: string, label: string | null = null) => addEnrichment(db, tenant, lead, {
    connector: 'discover', kind, value, label, confidence: null, source_url, source_date: '2026-12-23', retrieved_at: 1 })
  enrich('person', 'Dana Ruiz, Owner', 'https://cedar.example/team')
  enrich('email', 'dana@cedar.example', 'https://cedar.example/team', 'email verified on source page')
  enrich('qualification', 'MATCH 70/100: Cedar Studio is a design firm in Leeds.', 'https://cedar.example/')
  enrich('qualification', 'MATCH 95/100: Cedar Studio offers reliable, transparent and respectful service across three towns.', 'https://cedar.example/')
  // a better grade read on a directory is never told back, so it does not hide the own-site sentence
  enrich('qualification', 'MATCH 98/100: Cedar Studio is listed among the design studios that serve three towns.', 'https://directory.example/cedar-studio')
  // nor is another account's row for the same lead
  addEnrichment(db, 'another-account', lead, { connector: 'discover', kind: 'qualification', value: 'MATCH 99/100: Cedar Studio has been serving the town for over 70 years.',
    label: null, confidence: null, source_url: 'https://cedar.example/', source_date: '2026-12-23', retrieved_at: 1 })
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(scan)
  const id = createDraft(db, tenant, lead, 'Tally Books', { manual: true })
  const body = (db.prepare('SELECT body FROM outreach_messages WHERE id = ?').get(id) as { body: string }).body
  assert.equal(body.split('\n\n')[1], 'I saw on your site that Cedar Studio offers reliable, transparent and respectful service across three towns.')
  db.close()
})
