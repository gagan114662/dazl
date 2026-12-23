import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { countryStreet, countryStreetScope, evidenceStreetAgreement } from '../lib/connectors/country-street-address.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { createQueryJob, migrateScan } from '../lib/scan/store.ts'

// #2259: anonymized public-source contact pages and publisher records. The Canadian
// directory also prints the street and postal code; the site writes the suite differently.
const canadian = {
  company: 'Cypress Bay Digital Solutions',
  sourceTitle: 'Cypress Bay Digital Solutions - 400 University Ave Suite 103-A, Toronto, ON | Canadian Business Directory',
  site: 'cypressbaydigitalsolutions.example',
  source: 'https://canadian-directory.example/companydetail.cfm?company=472618_Cypress_Bay_Digital_Solutions_Toronto_ON',
  street: '400 University Avenue, Suite 103, Toronto, ON, M5G 1S5',
  quote: '400 University Ave Suite 103-A, Toronto, ON, M5G 1S5',
  email: 'info@cypressbaydigitalsolutions.example',
}
const american = {
  company: 'Verdant Orbit Software',
  sourceTitle: 'Verdant Orbit Software - Mobile App Development Company in Dallas',
  site: 'verdantorbitsoftware.example',
  source: 'https://business-reviews.example/verdant-orbit-software-company-in-dallas-176030405472618',
  street: '1341 W Mockingbird Ln suite 600w, Dallas, TX 75247',
  quote: '1341 W Mockingbird Ln #600W, Dallas, TX, 75247, United States',
  email: 'hello@verdantorbitsoftware.example',
}
const compactOffice = {
  company: 'Estuary Device Labs',
  sourceTitle: 'ESTUARY DEVICE LABS, INC.',
  site: 'estuarydevicelabs.example',
  source: 'https://public-awards.example/Detail/RecipDetail?arg_EntityId=Q291bnRyeUFkZHJlc3M%3D',
  street: '128 King Street Unit 300 San Francisco, CA 94107',
  quote: '128 KING ST UNIT 300 SAN FRANCISCO, CA 94107-1905',
  email: 'info@estuarydevicelabs.example',
}
type Fixture = typeof canadian

async function run(fixture: Fixture, where: string[], { linked = false, quote = fixture.quote, heading = 'Address', otherSection = '',
  headless = false, linkText, homeAddress = '', omitContactAddress = false, publisherMarkup = '', scheme = 'https' }: { linked?: boolean; quote?: string;
    heading?: string; otherSection?: string; headless?: boolean; linkText?: string; homeAddress?: string; omitContactAddress?: boolean;
    publisherMarkup?: string; scheme?: 'http' | 'https' } = {}) {
  const { company, sourceTitle, site, source, street, email } = fixture
  const contact = `https://${site}/contact-us/`
  const href = linked ? `<a href="${scheme}://www.${site}/">${linkText ?? `www.${site}/`}</a>` : ''
  const get: Get = async url => {
    const request = new URL(url)
    let body: string | undefined
    if (url === source) body = `<title>${sourceTitle}</title>${href}<p>${quote}</p>${publisherMarkup}`
    if (request.hostname === site) {
      if (request.pathname === '/robots.txt') body = 'User-agent: *\nDisallow:'
      if (request.pathname === '/') body = `<h1>${company}</h1>${homeAddress ? `<p>${homeAddress}</p>` : ''}<a href="${contact}">Contact us</a>`
      if (url === contact) {
        const address = omitContactAddress ? '' : `<p>${street}</p>`
        const mailbox = `<p><a href="mailto:${email}">${email}</a></p>`
        body = headless ? `${otherSection}${address}${mailbox}` : `<h1>Contact us</h1>${otherSection}<h3>${heading}</h3>${address}<h3>General inquiries</h3>${mailbox}`
      }
    }
    return { status: body === undefined ? 404 : 200, body: body ?? '', finalUrl: url }
  }
  const db = new Database(':memory:')
  try {
    migrateScan(db)
    migrateConnectors(db)
    const job = createQueryJob(db, 'tenant', { query: `Find software companies in ${where.join(', ')}` })
    db.prepare("UPDATE scan_jobs SET icp = ?, icp_inferred = 2, status = 'running' WHERE id = ?").run(JSON.stringify({ where }), job)
    db.prepare(`INSERT INTO leads (id,scan_job_id,company,signal,source_url,evidence_excerpt,confidence,score)
      VALUES ('lead',?,?,?,?,?,90,85)`).run(job, company, 'Software development services', source, quote)
    await crawlJob(db, 'tenant', job, { get, gapMs: 0, env: { SITECRAWL_ENABLED: '1' }, companyFirstContacts: true,
      textSites: linked ? [] : [{ leadId: 'lead', company, website: site }] })
    return db.prepare(`SELECT kind, value, source_url FROM lead_enrichments
      WHERE kind IN ('domain', 'domain_check', 'company_route') ORDER BY kind`).all()
  } finally { db.close() }
}

const kept = ({ site, email, source }: Fixture, basis: 'name_probe' | 'evidence_link_domain_label') => {
  const contact = `https://${site}/contact-us/`
  return [
    { kind: 'company_route', value: email, source_url: contact },
    { kind: 'domain', value: `${site}|${basis}`, source_url: basis === 'name_probe' ? `https://${site}/` : source },
    { kind: 'domain_check', value: `${site}|identity_checked`, source_url: contact },
  ]
}

test('#2259: a Canada-wide publisher link keeps the inbox when the company prints a provincial postal address', async () => {
  assert.deepEqual(await run(canadian, ['Canada'], { linked: true, quote: canadian.company }), kept(canadian, 'evidence_link_domain_label'))
})

for (const linkText of ['Website', 'Visit website']) {
  test(`#2259: a company-specific directory link labeled ${linkText} keeps the published inbox on a Canada-wide search`, async () => {
    assert.deepEqual(await run(canadian, ['Canada'], { linked: true, quote: canadian.company, linkText }), kept(canadian, 'evidence_link_domain_label'))
  })
}

test('#2259: a directory link to the company site over plain http keeps the published inbox', async () => {
  assert.deepEqual(await run(canadian, ['Canada'], { linked: true, quote: canadian.company, scheme: 'http' }), kept(canadian, 'evidence_link_domain_label'))
})

test('#2259: Website does not verify a structured directory candidate whose domain label differs from the company', async () => {
  const fixture = { ...canadian, site: 'cbds-toronto.example', email: 'info@cbds-toronto.example' }
  const record = JSON.stringify({ '@context': 'https://schema.org', '@type': 'LocalBusiness', name: fixture.company, url: `https://${fixture.site}/` })
  const publisherMarkup = `<script type="application/ld+json">${record}</script>`
  assert.deepEqual(await run(fixture, ['Canada'], { linked: true, quote: fixture.company, linkText: 'Website', publisherMarkup }), [])
})

test('#2259: a US-wide guess keeps the inbox when its ZIP address matches the directory evidence', async () => {
  assert.deepEqual(await run(american, ['United States']), kept(american, 'name_probe'))
})

test('#2259: a compact address without a city-region comma still keeps the corroborated inbox', async () => {
  const compact = { ...compactOffice, street: compactOffice.street.replace(', CA', ' CA') }
  assert.deepEqual(await run(compact, ['United States']), kept(compactOffice, 'name_probe'))
})

test('#2259: a Canada-wide guess can corroborate an address even when the homepage already places the company', async () => {
  const homeAddress = `${canadian.company}, Toronto, ON, Canada`
  const quote = canadian.quote.replace('103-A', '103')
  assert.deepEqual(await run(canadian, ['Canada'], { homeAddress, quote }), kept(canadian, 'name_probe'))
  assert.deepEqual(await run(canadian, ['Canada'], { homeAddress, quote: quote.replace('M5G 1S5', 'M5G 2C4') }), [])
})

test('#2259: a United States and Canada search keeps a guess whose street and postcode match in either country', async () => {
  const where = ['United States', 'Canada']
  const quote = canadian.quote.replace('103-A', '103')
  assert.deepEqual(await run(canadian, where, { quote }), kept(canadian, 'name_probe'))
  assert.deepEqual(await run(american, [...where].reverse()), kept(american, 'name_probe'))
  assert.deepEqual(await run(canadian, where, { quote: quote.replace('M5G 1S5', 'M5G 2C4') }), [])
  assert.deepEqual(await run(canadian, where, { quote: canadian.company }), [])
})

test('#2259: a name-only guess cannot use the same in-country address without an independent tie', async () => {
  assert.deepEqual(await run(canadian, ['Canada'], { quote: canadian.company }), [])
})

test('#2259: a guess does not use a directory address that gives another suite at the same street and postal code', async () => {
  assert.deepEqual(await run(canadian, ['Canada']), [])
})

test('#2259: a guessed street match cannot borrow another ZIP code or omit it', async () => {
  for (const quote of [american.quote.replace('75247', '75248'), american.quote.replace(', 75247', '')]) {
    assert.deepEqual(await run(american, ['United States'], { quote }), [], quote)
  }
})

test('#2259: a matching street and ZIP do not override a conflicting state in the corroborating address', async () => {
  const quote = american.quote.replace('Dallas, TX', 'Los Angeles, CA')
  assert.deepEqual(await run(american, ['United States'], { quote }), [])
})

test('#2259: a publisher state without a city can contradict a matching street and ZIP', async () => {
  const address = countryStreet(american.street, 'US')
  assert.ok(address)
  const matching = american.quote.replace(' #600W, Dallas, TX,', ', TX')
  const conflicting = matching.replace(', TX ', ', CA ')
  assert.equal(evidenceStreetAgreement(address, matching, 'US'), 'agrees')
  const rows = await run(american, ['United States'], { quote: conflicting })
  assert.deepEqual({ verdict: evidenceStreetAgreement(address, conflicting, 'US'), enrichmentCount: rows.length },
    { verdict: 'conflict', enrichmentCount: 0 })
})

test('#2259: a matching ZIP does not override a country contradiction in the corroborating address', async () => {
  const quote = american.quote.replace('United States', 'Mexico')
  assert.deepEqual(await run(american, ['United States'], { quote }), [])
})

test('#2259: a publisher link does not override the distinct suite printed by the same directory', async () => {
  assert.deepEqual(await run(canadian, ['Canada'], { linked: true }), [])
})

test('#2259: an unattributed directory link cannot identify a namesake in the requested country', async () => {
  const listing = { ...canadian, sourceTitle: 'Computer Programming Services in Toronto, ON | Canadian Business Directory' }
  assert.deepEqual(await run(listing, ['Canada'], { linked: true, quote: canadian.company, linkText: 'Website' }), [])
})

test('#2259: a homepage company heading alone does not attribute a street to the site owner', async () => {
  assert.deepEqual(await run(canadian, ['Canada'], {
    linked: true, quote: canadian.company, homeAddress: canadian.street, omitContactAddress: true,
  }), [])
})

test('#2259: an own-name street address printed only on the homepage keeps the published inbox', async () => {
  const [route, domain] = kept(canadian, 'evidence_link_domain_label')
  assert.deepEqual(await run(canadian, ['Canada'], {
    linked: true, quote: canadian.company, homeAddress: `${canadian.company}, ${canadian.street}`, omitContactAddress: true,
  }), [route, domain, { kind: 'domain_check', value: `${canadian.site}|identity_checked`, source_url: `https://${canadian.site}/` }])
})

test('#2259: a labeled office may place a multi-office site unless its homepage contradicts the country', async () => {
  const options = { linked: true, quote: canadian.company, otherSection: `<h3>Office Address</h3><p>${american.street}</p>` }
  assert.deepEqual(await run(canadian, ['Canada'], options), kept(canadian, 'evidence_link_domain_label'))
  assert.deepEqual(await run(canadian, ['Canada'], { ...options, homeAddress: `${canadian.company}, ${american.street}` }), [])
})

test('#2259: a single unheaded contact address counts, while a list without labels does not', async () => {
  const options = { linked: true, quote: canadian.company, headless: true }
  assert.deepEqual(await run(canadian, ['Canada'], options), kept(canadian, 'evidence_link_domain_label'))
  const otherSection = '<p>3199 Palladium Drive, Ottawa, ON K2T 0N9</p>'
  assert.deepEqual(await run(canadian, ['Canada'], { ...options, otherSection }), [])
})

test('#2259: a linked Canadian office is not proof of the United States', async () => {
  assert.deepEqual(await run(canadian, ['United States'], { linked: true, quote: canadian.company }), [])
})

test('#2259: an address nested under a client heading is not the site owner’s office', async () => {
  assert.deepEqual(await run(canadian, ['Canada'], { linked: true, quote: canadian.company, otherSection: '<h2>Clients</h2>' }), [])
})

test('#2259: a state abbreviation needs a compatible ZIP, not the name of a large city', () => {
  const address = '8500 Whittier Blvd, Pico Rivera, CA 90660'
  assert.equal(countryStreet(address, 'US')?.postal, '90660')
  assert.equal(countryStreet(address.replace('90660', '04109'), 'US'), null)
})

test('#2259: the fallback scope never broadens a city, state, province or mixed request', () => {
  for (const where of [['Dallas, TX'], ['Texas'], ['Ontario'], ['Toronto, Canada'], ['United States', 'Canada']]) {
    assert.equal(countryStreetScope(where), null, where.join(', '))
  }
})
