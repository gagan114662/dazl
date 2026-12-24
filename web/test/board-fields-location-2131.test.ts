import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import * as sc from '../lib/connectors/sitecrawl.ts'
import { routedDomain } from './helpers/mailbox-evidence.ts'
import { COMPANY_INBOX_LABEL, discoverContact, discoverState } from '../lib/discover/card.ts'

// #2131: a job board's posting page gives the employer, the place and the employer's website as separate template fields, and the
// employer's own site prints no location. The markup is the header card of a provincial association's job board as read on 2026-11-27
// (same shape as test/posting-field-site-2145.test.ts, including the "Calgary (City), Alberta" wording); the firm and hosts are invented.
const SRC = 'https://jobs.board.example/job/2000742/senior-staff-accountant/'
const SITE = 'bwlp.example'
const COMPANY = 'Birchwood Tax Professional Corporation'
const row = (kind: string, label: string, value: string) => `<div class="cf margin-bottom-5 job-detail-description__${kind}">
    <dt class="grid-item two-fifths portable-one-whole palm-one-half">
      ${label}
    </dt>
    <dd class="grid-item three-fifths portable-one-whole palm-one-half">${value}</dd>
  </div>`
const employerRow = (name = COMPANY) => row('recruiter', 'Employer', `<a href="/employer/203842/profile/"><span>${name}</span></a>`)
const websiteRow = (host = SITE) => row('website-upsell', 'Website', `<a href="https://www.${host}/" target="_blank">https://www.${host}/</a>`)
const locationRow = (place = 'Calgary (City), Alberta') => row('location', 'Location', `<span>${place}</span>`)
const card = (...rows: string[]) => `<html><body><h1>Senior Staff Accountant</h1><div class="block--larger card highlight-lighter"><dl class="grid">
  ${rows.join('\n  ')}</dl></div><p>We offer a flexible schedule and a busy public practice desk.</p><a href="https://www.board.example/post-a-job">Post a job</a></body></html>`
const BOARD = card(employerRow(), websiteRow(), locationRow())

const html = (b: string) => `<html><body>${b}</body></html>`
const NO_PLACE = { '/': html(`<h1>${COMPANY}</h1><p>Tax and advisory services.</p><a href="/contact">Contact</a>`), '/contact': html(`<p>Email our partner: partners@${SITE}</p>`) }

async function crawl(evidence: string, sites: Record<string, Record<string, string>>, company = COMPANY) {
  const db = new Database(':memory:'); migrateScan(db); migrateConnectors(db)
  const job = createJob(db, 'A', { business_name: 'S', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running', icp = ? WHERE id = ?").run(JSON.stringify({ summary: 's', where: ['Calgary, Alberta'] }), job)
  db.prepare('INSERT INTO leads (id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence,score,review_reason) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('L1', job, company, null, 'Hiring a Senior Staff Accountant in Calgary', SRC, `${company} is hiring a Senior Staff Accountant in Calgary, Alberta`, 90, 70, null)
  const get: sc.Get = async url => {
    const u = new URL(url); const host = u.hostname.replace(/^www\./, '')
    if (url === SRC) return { status: 200, body: evidence, finalUrl: url }
    const site = sites[host]
    if (!site) return null
    if (u.pathname === '/robots.txt') return { status: 200, body: 'User-agent: *\nAllow: /', finalUrl: url }
    const b = site[u.pathname]
    return b !== undefined ? { status: 200, body: b, finalUrl: url } : { status: 404, body: '', finalUrl: url }
  }
  await sc.crawlJob(db, 'A', job, { get, gapMs: 0, env: {}, now: Date.parse('2026-11-27T12:00:00Z'), redirectOf: async () => null })
  const domain = (db.prepare('SELECT company_domain FROM leads WHERE id = ?').get('L1') as { company_domain: string | null }).company_domain
  const emails = (db.prepare("SELECT value FROM lead_enrichments WHERE lead_id = 'L1' AND connector = 'sitecrawl' AND kind = 'email'").all() as { value: string }[]).map(r => r.value)
  const proofs = db.prepare("SELECT label, source_url FROM lead_enrichments WHERE lead_id = 'L1' AND kind = 'domain_check' AND value LIKE '%|identity_checked'").all() as { label: string; source_url: string }[]
  db.close()
  return { domain, emails, proofs }
}
const held = (r: Awaited<ReturnType<typeof crawl>>, why: string) => {
  assert.equal(r.domain, null, why); assert.deepEqual(r.emails, [], why); assert.deepEqual(r.proofs, [], why)
}

test('#2131 the source page gives employer, place and website as fields and the site states no place: the contact is kept, the place credited to the source page', async () => {
  const r = await crawl(BOARD, { [SITE]: NO_PLACE })
  assert.equal(r.domain, SITE)
  assert.deepEqual(r.emails, [`partners@${SITE}`])
  assert.equal(r.proofs.length, 1)
  assert.equal(r.proofs[0].source_url, SRC)
  assert.match(r.proofs[0].label, /source page fields location evidence: .*Calgary \(City\), Alberta/)
})

// The inbox is shown as the company's contact; a shared inbox never makes the lead Ready, even when its domain receives mail (#2606).
test('#2131 posting-bound location keeps the sourced company inbox as the lead\'s company contact', async () => {
  const r = await crawl(BOARD, { [SITE]: NO_PLACE })
  const lead = {
    source_kind: 'discover', company_domain: r.domain, fit: 4, intent: 4,
    signal: 'Hiring a Senior Staff Accountant in Calgary', source_url: SRC,
    event_date: new Date().toISOString().slice(0, 10), event_date_proof: 'page_bound' as const,
    enrichments: [{ connector: 'discover', kind: 'email', value: r.emails[0], source_url: `https://${SITE}/contact`, label: COMPANY_INBOX_LABEL }, routedDomain(SITE)],
  }
  assert.equal(discoverContact(lead)?.email?.address, `partners@${SITE}`)
  assert.equal(discoverContact(lead)?.companyInbox, true)
  assert.equal(discoverState(lead), 'no_contact')
})

test('#2131 a plain table-row layout of the same three fields is read the same way', async () => {
  const page = html(`<h1>Senior Staff Accountant</h1><table><tr><th>Company</th><td>${COMPANY}</td></tr><tr><th>Employer website</th><td>${SITE}</td></tr><tr><th>Job location</th><td>Calgary, Alberta</td></tr></table>`)
  assert.equal((await crawl(page, { [SITE]: NO_PLACE })).domain, SITE)
})

// Conflict cases: each is refused before and after the change.
test('#2131 conflict: the same employer name is listed in two places on the source page', async () => {
  held(await crawl(card(employerRow(), websiteRow(), locationRow(), employerRow(), locationRow('Halifax (City), Nova Scotia')), { [SITE]: NO_PLACE }), 'two cards, two places')
  held(await crawl(card(employerRow(), websiteRow(), locationRow(), locationRow('Halifax (City), Nova Scotia')), { [SITE]: NO_PLACE }), 'two location fields')
  held(await crawl(card(employerRow(), websiteRow(), locationRow('Calgary, Alberta; Halifax, Nova Scotia')), { [SITE]: NO_PLACE }), 'one field, two places')
})

test('#2131 conflict: the employer site states a different place', async () => {
  held(await crawl(BOARD, { [SITE]: { ...NO_PLACE, '/': html(`<h1>${COMPANY}</h1><p>Suite 5, 40 Queen St, Halifax, NS B3J 1A1</p><a href="/contact">Contact</a>`) } }), 'homepage address elsewhere')
  held(await crawl(BOARD, { [SITE]: { ...NO_PLACE, '/contact': html(`<h1>Contact ${COMPANY}</h1><p>${COMPANY}, 40 Queen St, Halifax, NS B3J 1A1</p><p>Our office is at 40 Queen St, Halifax, NS B3J 1A1.</p><p>partners@${SITE}</p>`) } }), 'contact page office elsewhere')
})

test('#2131 conflict: the source page does not link the site (a same-name guessed domain stays held)', async () => {
  const guess = { 'birchwoodtaxprofessionalcorporation.com': { '/': html(`<h1>${COMPANY}</h1><p>Tax and advisory services.</p><a href="/contact">Contact</a>`), '/contact': html('<p>partners@birchwoodtaxprofessionalcorporation.com</p>') } }
  held(await crawl(card(employerRow(), locationRow()), { ...guess, [SITE]: NO_PLACE }), 'no Website field')
  held(await crawl(card(employerRow(), websiteRow('otherfirm.example'), locationRow()), { ...guess, [SITE]: NO_PLACE }), 'Website field names another host')
})

test('#2131 conflict: the Employer field names a different employer than the lead', async () => {
  held(await crawl(card(employerRow('Northline Staffing Agency'), websiteRow(), locationRow()), { [SITE]: NO_PLACE }), 'another employer')
  held(await crawl(card(employerRow(`${COMPANY} of Halifax`), websiteRow(), locationRow()), { [SITE]: NO_PLACE }), 'a longer name')
  held(await crawl(card(websiteRow(), locationRow()), { [SITE]: NO_PLACE }), 'no Employer field')
})

test('#2131 conflict: the Location field is another place, absent, or contradicted by the posting text', async () => {
  held(await crawl(card(employerRow(), websiteRow(), locationRow('Halifax (City), Nova Scotia')), { [SITE]: NO_PLACE }), 'another place')
  held(await crawl(card(employerRow(), websiteRow()), { [SITE]: NO_PLACE }), 'only the lead summary names the place')
  held(await crawl(BOARD.replace('<p>We offer', `<p>${COMPANY} is hiring for this role in Halifax, Nova Scotia.</p><p>We offer`), { [SITE]: NO_PLACE }), 'posting text names another place')
})

test('#2131 conflict: fields a visitor cannot see, or the same words in running text, are not fields', async () => {
  for (const wrap of [(s: string) => `<div hidden>${s}</div>`, (s: string) => `<!-- ${s} -->`, (s: string) => `<div style="display: none">${s}</div>`]) {
    held(await crawl(card(employerRow(), websiteRow(), wrap(locationRow())), { [SITE]: NO_PLACE }), 'hidden location')
    held(await crawl(card(wrap(employerRow()), websiteRow(), locationRow()), { [SITE]: NO_PLACE }), 'hidden employer')
  }
  held(await crawl(html(`<h1>Senior Staff Accountant</h1><p>Employer: ${COMPANY}</p><p>Location: Calgary, Alberta</p><dl><dt>Website</dt><dd>${SITE}</dd></dl>`), { [SITE]: NO_PLACE }), 'running text')
})

// Pin: inputs the rule before this change already accepted give the same domain, contact and recorded proof.
test('#2131 pin: results for inputs the earlier rule accepted are unchanged', async () => {
  const stated = { ...NO_PLACE, '/': html(`<h1>${COMPANY}</h1><p>Suite 400, 123 8 Ave SW, Calgary, AB T2P 1B3</p><a href="/contact">Contact</a>`) }
  const homepage = [{ label: 'identity-check-v2: homepage names the company and the place or address agrees', source_url: `https://${SITE}/` }]
  // the site's own homepage states the place: with the three fields, and with only a Website field
  assert.deepEqual(await crawl(BOARD, { [SITE]: stated }), { domain: SITE, emails: [`partners@${SITE}`], proofs: homepage })
  assert.deepEqual(await crawl(card(websiteRow()), { [SITE]: stated }), { domain: SITE, emails: [`partners@${SITE}`], proofs: homepage })
  // the posting's own hiring sentence states the place (the rule merged for #2161): still the sentence that is cited, also beside the fields
  const sentence = `${COMPANY} is hiring a Senior Staff Accountant in Calgary, Alberta.`
  const posting = [{ label: `identity-check-v2: employer posting location evidence: ${sentence}`, source_url: SRC }]
  const link = `<a href="https://${SITE}/">Visit employer website</a>`
  assert.deepEqual(await crawl(html(`<h1>Senior Staff Accountant</h1><p>${sentence}</p>${link}`), { [SITE]: NO_PLACE }), { domain: SITE, emails: [`partners@${SITE}`], proofs: posting })
  assert.deepEqual(await crawl(BOARD.replace('<p>We offer', `<p>${sentence}</p><p>We offer`), { [SITE]: NO_PLACE }), { domain: SITE, emails: [`partners@${SITE}`], proofs: posting })
})

// Review of PR #2374: the Location value must name exactly one city (optionally with its region and country).
const fieldPlace = (value: string, where: string[], company = COMPANY, employer = company) =>
  sc.postingFieldPlace(company, card(employerRow(employer), websiteRow(), locationRow(value)), where, SITE)
const CALGARY = ['Calgary, Alberta'], AUSTIN = ['Austin, Texas']

test('#2131 a Location value naming one city, with or without its region and country, is read', () => {
  for (const v of ['Calgary (City), Alberta', 'Calgary, AB', 'Calgary, Alberta', 'Calgary, Alberta, Canada']) assert.equal(fieldPlace(v, CALGARY), v, v)
  for (const v of ['Austin, TX', 'Austin, Texas', 'Austin, TX, United States']) assert.equal(fieldPlace(v, AUSTIN), v, v)
})

test('#2131 conflict: a Location value listing more than one place gives nothing', () => {
  for (const v of ['Calgary, AB · Vancouver, BC', 'Calgary, AB +2 more', 'Calgary, AB • Vancouver, BC', 'Calgary, AB, Vancouver, BC', 'Calgary, Vancouver', 'Calgary, Alberta (multiple)', 'Various, Alberta', 'Calgary, AB or Vancouver, BC'])
    assert.equal(fieldPlace(v, CALGARY), null, v)
  for (const v of ['Austin, TX · Denver, CO', 'Austin, TX, Denver, CO', 'Austin, TX - Multiple Locations', 'Austin, TX, Denver', 'Austin, Denver, CO', 'Austin, TX and various locations'])
    assert.equal(fieldPlace(v, AUSTIN), null, v)
})

test('#2131 conflict: a remote, hybrid or vague Location value gives nothing', () => {
  for (const v of ['Remote (Calgary, Alberta)', 'Hybrid - Calgary, Alberta', 'Hybrid (Calgary, Alberta)', 'Hybrid, Calgary, Alberta', 'Near Calgary, Alberta', 'Greater Calgary Area', 'Calgary Area, Alberta', 'Calgary Region', 'Alberta', 'Canada', 'Remote'])
    assert.equal(fieldPlace(v, CALGARY), null, v)
  for (const v of ['Remote, US (Austin, TX preferred)', 'Remote, Austin, TX', 'Austin, TX (Remote)', 'Texas'])
    assert.equal(fieldPlace(v, AUSTIN), null, v)
})

test('#2131 conflict: the Employer field must be the lead company in full; only a legal-form suffix may differ', () => {
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Acme Group', 'Acme Holdings'), null)
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Acme Group', 'Acme'), null)
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Acme Holdings Ltd.', 'Acme Group Ltd.'), null)
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Birchwood Tax Partners', 'Birchwood Tax'), null)
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Acme Group', 'Acme Group'), 'Calgary, Alberta')
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Acme Group Inc.', 'Acme Group'), 'Calgary, Alberta')
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Birchwood Tax', 'Birchwood Tax Ltd'), 'Calgary, Alberta')
  assert.equal(fieldPlace('Calgary, Alberta', CALGARY, 'Birchwood Tax & Advisory LLP', 'Birchwood Tax and Advisory'), 'Calgary, Alberta')
})

// Two cards on one page: the Website must sit in the same card as the Employer and the Location.
const cards = (...groups: string[][]) => `<html><body><h1>Senior Staff Accountant</h1>${groups.map(rows => `<div class="card"><dl class="grid">${rows.join('')}</dl></div>`).join('<h2>Similar jobs</h2>')}</body></html>`
test('#2131 conflict: with two cards, a Website in another card than the Employer and Location gives nothing', async () => {
  const split = cards([employerRow(), locationRow()], [employerRow(), websiteRow()])
  assert.equal(sc.postingFieldPlace(COMPANY, split, CALGARY, SITE), null)
  held(await crawl(split, { [SITE]: NO_PLACE }), 'website in the second card')
  const other = cards([employerRow(), locationRow()], [websiteRow()])
  assert.equal(sc.postingFieldPlace(COMPANY, other, CALGARY, SITE), null)
  held(await crawl(other, { [SITE]: NO_PLACE }), 'website alone in the second card')
  // a second card for another employer, or a second website, is ambiguous and gives nothing either
  assert.equal(sc.postingFieldPlace(COMPANY, cards([employerRow(), websiteRow(), locationRow()], [employerRow('Northline Staffing Agency'), websiteRow('otherfirm.example'), locationRow()]), CALGARY, SITE), null)
  assert.equal(sc.postingFieldPlace(COMPANY, cards([employerRow(), websiteRow(), locationRow()], [employerRow(), websiteRow('otherfirm.example'), locationRow()]), CALGARY, SITE), null)
  // the same three fields in one card, twice over (the card repeated in a sidebar), are one statement
  assert.equal(sc.postingFieldPlace(COMPANY, cards([employerRow(), websiteRow(), locationRow()]), CALGARY, SITE), 'Calgary (City), Alberta')
  assert.equal(sc.postingFieldPlace(COMPANY, cards([employerRow(), websiteRow(), locationRow()]), CALGARY, 'otherfirm.example'), null)
})

test('#2131 conflict: a site named only by a link label, with the Employer and Location in fields, is not the card\'s site', async () => {
  held(await crawl(card(employerRow(), locationRow()).replace('<p>We offer', `<a href="https://${SITE}/">Visit employer website</a><p>We offer`), { [SITE]: NO_PLACE }), 'link outside the card')
})

// Round 2 review of PR #2374.
test('#2131 conflict: a Location value that is a list without commas gives nothing', () => {
  for (const v of ['Calgary<br>Edmonton', 'Calgary<br/>Edmonton, Alberta', '<ul><li>Calgary</li><li>Edmonton</li></ul>', '<ul><li>Calgary, Alberta</li><li>Edmonton, Alberta</li></ul>', '<p>Calgary, Alberta</p><p>Edmonton, Alberta</p>', '<div>Calgary, Alberta</div><div>Calgary, Alberta</div>',
    'Calgary Edmonton', 'Calgary Red Deer Edmonton', 'Calgary-Edmonton, Alberta', 'Calgary Edmonton, Alberta', 'Calgary - Edmonton, Alberta'])
    assert.equal(fieldPlace(v, CALGARY), null, v)
  // one line inside block or inline markup is still one value
  assert.equal(sc.postingFieldPlace(COMPANY, card(employerRow(), websiteRow(), row('location', 'Location', '<p><strong>Calgary, Alberta</strong></p>')), CALGARY, SITE), 'Calgary, Alberta')
})

test('#2131 conflict: the city part itself must be the requested city, not any word before the requested region', () => {
  for (const v of ['Onsite, Alberta', 'On-site, Alberta', 'Telecommute, Alberta', 'Edmonton, Alberta', 'Edmonton (City), Alberta', 'Work From Home Calgary', 'Work From Home, Alberta', 'Onsite Calgary, Alberta', 'Calgary Onsite, Alberta', 'Head Office, Alberta', 'Downtown Calgary, Alberta', 'Calgary, Texas', 'Calgary, Canada, Texas'])
    assert.equal(fieldPlace(v, CALGARY), null, v)
})

test('#2131 conflict: when the request names a region, a bare city name of the same spelling gives nothing', () => {
  for (const [v, where] of [['Paris', 'Paris, Texas'], ['London', 'London, Ontario'], ['Portland', 'Portland, Maine'], ['Calgary', 'Calgary, Alberta'], ['Paris, France', 'Paris, Texas'], ['London, United Kingdom', 'London, Ontario'], ['Portland, OR', 'Portland, Maine'], ['Portland, United States', 'Portland, Maine']] as const)
    assert.equal(fieldPlace(v, [where]), null, `${v} for ${where}`)
  // a region given as its own entry of the request counts the same
  assert.equal(fieldPlace('Calgary', ['Calgary', 'Alberta']), null)
  assert.equal(fieldPlace('Calgary, AB', ['Calgary', 'Alberta']), 'Calgary, AB')
  // the value names the requested region: read
  assert.equal(fieldPlace('Portland, ME', ['Portland, Maine']), 'Portland, ME')
  assert.equal(fieldPlace('Paris, TX', ['Paris, Texas']), 'Paris, TX')
  assert.equal(fieldPlace('Portland, Maine, United States', ['Portland, Maine, United States']), 'Portland, Maine, United States')
  assert.equal(fieldPlace('Portland, ME', ['Portland, Maine, United States']), 'Portland, ME')
  // a request that names no region can be met by the bare city
  assert.equal(fieldPlace('Calgary', ['Calgary']), 'Calgary')
  // a request for a region only names no city for the field to match
  assert.equal(fieldPlace('Calgary, Alberta', ['Alberta']), null)
})
