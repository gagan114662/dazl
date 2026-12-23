import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { crawlJob, findCompanySitesWithBasis, type Get } from '../lib/connectors/sitecrawl.ts'
import { enrichmentsForLeads, migrateConnectors } from '../lib/connectors/store.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

// #2259: in the last 14 production searches most contact rejections were "location unconfirmed ... (a guessed domain needs the
// site's own location)" on sites that state no city on their homepage. The sentences, headings and address lines below are the
// visible text of those production pages; company names, people, domains, mailboxes and street numbers are stand-ins. HTML tags are the
// transport stub, not a recording of the original markup.

type Site = {
  company: string
  domain: string
  proofUrl: string // the page the lead was found on
  proof: string
  home: string
  contact: string // markup of /contact
  about?: string // markup of /about
  email: string // the shared mailbox the contact page prints
}

// The scan profile has the production shape: the reviewed place in "where" and its country.
async function crawl(where: string[], site: Site, guessed: boolean) {
  const country = where[0].endsWith('Australia') ? 'AU' : 'CA'
  const db = new Database(':memory:')
  try {
    migrateScan(db)
    migrateConnectors(db)
    const job = createQueryJob(db, 'tenant', { query: 'Companies that are hiring' })
    db.prepare("UPDATE scan_jobs SET status = 'running', icp = ?, icp_inferred = 3 WHERE id = ?").run(JSON.stringify({
      summary: 'Companies that are hiring', who: [], industries: [], sizes: [], where, signals: [], exclude: [], country, language: 'en', window_days: 90,
    }), job)
    db.prepare(`INSERT INTO leads (id,scan_job_id,company,company_domain,signal,source_url,evidence_excerpt,confidence,score)
      VALUES ('lead',?,?,?,?,?,?,90,85)`).run(job, site.company, site.domain, site.proof, site.proofUrl, site.proof)
    const get: Get = async url => {
      const u = new URL(url)
      if (u.hostname.replace(/^www\./, '') !== site.domain) return null
      const page = (path: string) => path === '/robots.txt' ? 'User-agent: *\nAllow: /'
        : path === '/' ? `<p>${site.home}</p><a href="/contact">Contact</a><a href="/about">About</a>`
        : path === '/contact' ? `${site.contact}<a href="mailto:${site.email}">${site.email}</a>`
        : path === '/about' && site.about ? site.about
        : url === site.proofUrl ? `<p>${site.proof}</p>` : null
      const body = page(u.pathname)
      return { status: body ? 200 : 404, body: body ?? '', finalUrl: url }
    }
    await crawlJob(db, 'tenant', job, { get, gapMs: 0, env: {}, ...(guessed ? { textSites: [{ company: site.company, website: site.domain }] } : {}) })
    return enrichmentsForLeads(db, 'tenant', ['lead']).lead ?? []
  } finally { db.close() }
}

const sydney = ['Sydney, Australia']
const toronto = ['Toronto, Ontario']
const kept = (rows: { kind: string; value: string }[], email: string) => rows.some(row => row.kind === 'email' && row.value === email)
const refused = (rows: { kind: string; value: string }[]) =>
  rows.some(row => row.kind === 'contact_rejected' && /location/.test(row.value)) && !rows.some(row => row.kind === 'email' || row.kind === 'person')

// The lead was found on the company's own site, whose homepage names no city. Production read each of these hosts as a name guess
// and refused it: the .com.au label kept "com", "&" was spelled "and", and "The" was dropped from the name but not the domain.
const ownSites: (Site & { shape: string })[] = [
  {
    shape: 'a two-part public suffix',
    company: 'Brightline Marketing Australia', domain: 'brightlinemarketing.com.au', proofUrl: 'https://brightlinemarketing.com.au/',
    proof: 'Brightline Marketing Australia provides SEO, AEO, Google Ads, Meta Ads, website design, analytics, digital marketing and AI automation services for Australian businesses.',
    home: 'Brightline Marketing Australia provides SEO, AEO, Google Ads, Meta Ads, website design, analytics, digital marketing and AI automation services for Australian businesses.',
    contact: '<p>Get in touch with our team.</p>', email: 'info@brightlinemarketing.com.au',
  },
  {
    shape: 'the leading "The" of the name',
    company: 'The Harbour Agency', domain: 'theharbouragency.com.au', proofUrl: 'https://theharbouragency.com.au',
    proof: 'As a leading financial services advertising agency, The Harbour Agency specialises in delivering innovative communications across the full spectrum of financial services.',
    home: 'We acknowledge the Traditional Owners of the land on which we work and live. We pay respect to Elders past, present and emerging today. &copy; Copyright 2019 The Harbour Agency - Privacy and Terms &amp; Conditions',
    contact: '<p>Chat with us: 8042 6980</p>', email: 'hello@theharbouragency.com.au',
  },
]
for (const site of ownSites) {
  test(`#2259 keeps contacts from the lead's own site that names no city when its domain has ${site.shape}`, async () => {
    const rows = await crawl(sydney, site, false)
    assert.ok(kept(rows, site.email), JSON.stringify(rows))
    assert.equal(rows.some(row => row.kind === 'contact_rejected'), false, JSON.stringify(rows))
  })
}

test('#2259 keeps contacts from the lead\'s own site when the company name has "&" and its domain drops it', async () => {
  const rows = await crawl(toronto, {
    company: 'Birch & Lane Dentistry', domain: 'birchlanedentistry.com', proofUrl: 'https://www.birchlanedentistry.com/our-team/',
    proof: 'As the leader of our administrative team and Hygiene Coordinator, Dianne plays a key role in keeping daily operations running smoothly.',
    home: 'Birch &amp; Lane Dentistry. Prevention first—exams, cleanings, sealants, and practical coaching for healthier habits.',
    contact: '<p>Tel: 416-398-7460</p>', email: 'info@birchlanedentistry.com',
  }, false)
  assert.ok(kept(rows, 'info@birchlanedentistry.com'), JSON.stringify(rows))
})

// A proof host whose name only starts with the company's full name, every word kept, is another business's site.
for (const [company, host] of [['The Alpha', 'thealphabet.com.au'], ['Smith Group', 'smithgrouptravel.com']]) {
  test(`#2259 a proof page on ${host} is not the own site of ${company}`, () => {
    const sites = findCompanySitesWithBasis(company, `<p>${company} is hiring.</p>`, `https://${host}/careers`)
    assert.equal(sites.some(site => site.basis === 'evidence_own_domain'), false, JSON.stringify(sites))
  })
}

// A guessed site (the domain came from the company name) whose homepage names no city. Its contact or about page prints its address.
const guessedSite = (contact: string): Site => ({
  company: 'Northgate Dental Services Corporation', domain: 'northgatedentalservices.ca',
  proofUrl: 'https://jobs.publisher.example/view/patient-care-specialist', proof: 'Patient Care Specialist',
  home: 'Northgate Dental Services (NDS) proudly supports some of the best dental offices and dental professionals across Canada.',
  contact, email: 'info@northgatedentalservices.ca',
})

test('#2259 a guessed site that names no city on its homepage is placed by the address under its own heading on its contact page', async () => {
  const rows = await crawl(toronto, guessedSite('<h3>Head Office</h3><p>#300-120 Elm St. Toronto, Ontario M4Y 1Z9 1 (800) 975-8494</p>'), true)
  assert.ok(kept(rows, 'info@northgatedentalservices.ca'), JSON.stringify(rows))
})

test('#2259 a guessed site that names no city on its homepage is placed by the address line on its about page', async () => {
  const rows = await crawl(sydney, {
    company: 'Coastline Advisory', domain: 'coastlineadvisory.com.au', proofUrl: 'https://jobs.publisher.example/view/account-manager',
    proof: 'Account Manager', home: 'Coastline Advisory provides strategy and execution services for Australian businesses.',
    contact: '<p>Get in touch with our team.</p>', about: '<p>11 Harbour Ave, Sydney Olympic Park, NSW 2127, Australia</p>', email: 'info@coastlineadvisory.com.au',
  }, true)
  assert.ok(kept(rows, 'info@coastlineadvisory.com.au'), JSON.stringify(rows))
})

// Namesakes stay refused: the contact page's own address is in another city, the page only names the asked city in prose, or
// nothing ties an address in the asked city to the business. An address under another business's heading on a contact page is
// owned by subpage-location-1122.test.ts.
test('#2259 a guessed site whose contact page gives its address in another city stays refused', async () => {
  const rows = await crawl(toronto, guessedSite('<p>#210 855 42 Avenue SE Calgary, AB T2G 1Y8</p>'), true)
  assert.ok(refused(rows), JSON.stringify(rows))
})

test('#2259 a guessed site whose contact page names the asked city only in prose stays refused', async () => {
  const rows = await crawl(toronto, guessedSite('<p>Join the many families who trust us for General &amp; Family Dentistry in Toronto.</p>'), true)
  assert.ok(refused(rows), JSON.stringify(rows))
})

test('#2259 a guessed site whose about page prints an address in the asked city under another heading stays refused', async () => {
  const rows = await crawl(sydney, {
    company: 'Coastline Advisory', domain: 'coastlineadvisory.com.au', proofUrl: 'https://jobs.publisher.example/view/account-manager',
    proof: 'Account Manager', home: 'Coastline Advisory provides strategy and execution services for Australian businesses.',
    contact: '<p>Get in touch with our team.</p>', about: '<h2>Our partners</h2><p>11 Harbour Ave, Sydney Olympic Park, NSW 2127, Australia</p>',
    email: 'info@coastlineadvisory.com.au',
  }, true)
  assert.ok(refused(rows), JSON.stringify(rows))
})

test('#2259 a guessed site whose contact page lists several addresses in the asked city with no heading stays refused', async () => {
  const rows = await crawl(toronto, guessedSite('<p>Find our products at these offices.</p><p>120 Elm St. Toronto, Ontario M4Y 1Z9</p><p>250 Front St. W, Toronto, Ontario M5V 3G5</p>'), true)
  assert.ok(refused(rows), JSON.stringify(rows))
})
