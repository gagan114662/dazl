import assert from 'node:assert/strict'
import test from 'node:test'
import type { DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'
import { siteNamesCompany, verifyContact, type Enriched } from '../lib/discover/enrich.ts'

// Refs #1941. Production, 2026-12-22: the top reason a proposed person was refused was "the company is not beside the name on
// another site". A company saved with its legal form ("..., Inc.") was not recognised where a page prints the name without it, and
// a company whose name has "&" was not recognised on its own website. All names here are fictional.
const person = 'Dana Ruiz', title = 'Chief Sales Officer'
const news = 'https://trade-news.example/story'
function check(company: string, text: string, pageTitle = 'Industry people on the move', url = news) {
  const page: SeenPage = { url, title: pageTitle, page_age: null, text }
  const candidate: Enriched = { domain: null, person, title, person_source_url: url, linkedin_url: null, email: null, email_source_url: null }
  return verifyContact({ company, domain: null, person: null, title: null, email: null } as DiscoveredLead, candidate, new Map([[url, page]])).person
}

test('#1941 another site may print the company without its legal form beside the person', () => {
  for (const [company, text] of [
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Northgate Tire Distributors, said the new site opens in May.`],
    ['Harbour Consulting & Engineering, PLLC', `${person} is ${title} of Harbour Consulting and Engineering.`],
    ['Harbour Consulting and Engineering, PLLC', `Harbour Consulting & Engineering named ${person} ${title}.`],
    ['Northgate Tire Distributors, Inc.', `${person} joined Northgate Tire Distributors as ${title}.`],
    ['Kestrel Teknoloji A.Ş.', `${person}, ${title}, Kestrel Teknoloji`],
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Northgate Tire Distributors Incorporated.`],
  ]) assert.equal(check(company, text), person, text)
})

test('#1941 a page about the company, titled without its legal form, names the company\'s people', () => {
  const far = `${person}, ${title}. ` + 'The warehouse serves independent dealers. '.repeat(12)
  assert.equal(check('Northgate Tire Distributors, Inc.', far, 'Northgate Tire Distributors | Member profile'), person)
  assert.equal(check('Northgate Tire Distributors, Inc.', far, 'Northgate Tire Distributors Canada | Member profile'), null)
  assert.equal(check('Northgate Tire Distributors, Inc.', far, 'Dealers of Northgate Tire Distributors | Member profile'), null)
})

test('#1941 a namesake, a longer name, another legal entity and an unrelated page are still refused', () => {
  for (const [company, text] of [
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Northgate Tire Distributors Canada, spoke.`],
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Great Northgate Tire Distributors, spoke.`],
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Northgate Tire Distributors Ltd, spoke.`],
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Northgate Tire Distributors & Sons, spoke.`],
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Northgate Tire-Distributors-West, spoke.`],
    ['Northgate Tire Distributors, Inc.', `${person}, ${title} at Westfield Tire Supply, spoke.`],
    ['Northgate Tire Distributors, Inc.', `${person}, ${title}. Northgate dealers sell tire brands through distributors.`],
    // One word left is too little: it may be a surname, a place or another firm.
    ['Northgate Inc.', `${person}, ${title} at Northgate, spoke.`],
  ]) assert.equal(check(company, text), null, text)
  assert.equal(check('Northgate Tire Distributors, Inc.', `${person}, former ${title} at Northgate Tire Distributors, retired.`), null)
})

test('#1941 a company\'s own website is recognised with "&" or "and", and without PLLC', () => {
  const own = 'About us. Harbour Consulting & Engineering. A transportation firm.'
  assert.equal(siteNamesCompany('Harbour Consulting & Engineering, PLLC', 'hce-eng.example', own), true)
  assert.equal(siteNamesCompany('Harbour Consulting and Engineering', 'hce-eng.example', own), true)
  assert.equal(siteNamesCompany('Harbour Consulting & Engineering, PLLC', 'other.example', 'Harbour views. Consulting & engineering jobs.'), false)
  assert.equal(siteNamesCompany('Harbour PLLC', 'other.example', 'A hotel on the harbour.'), false, 'one word says too little')
})
