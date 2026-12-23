// #2550: the accuracy set scores a company read (the old site reader, the fast read) against labels written from the same saved pages.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readOld, printed, score, scoreTable, unprinted, type Label, type ReadRow, type SavedCompany, type SavedResponse } from '../lib/evals/read-accuracy.ts'

const F = (n: string) => readFileSync(new URL(`./fixtures/buyer-pages/${n}`, import.meta.url), 'utf8')
const page = (url: string, body: string): SavedResponse => ({ status: 200, body, finalUrl: url })
const noRobots = (host: string): SavedResponse => ({ status: 404, body: '', finalUrl: `https://${host}/robots.txt` })
const company = (company_id: string, website: string, responses: SavedCompany['responses']): SavedCompany =>
  ({ company_id, name: company_id, website, country: 'US', category: 'software', saved_at: 0, responses })

// Simple AI's own pages, saved 2026-11-22 (test/buyer-pages-crawl.test.ts reads the same people from them one page at a time).
const simple = company('simple', 'https://usesimple.ai/', {
  'https://usesimple.ai/robots.txt': noRobots('usesimple.ai'),
  'https://usesimple.ai/': page('https://usesimple.ai/', F('usesimple.ai-home.html')),
  'https://usesimple.ai/team/': page('https://usesimple.ai/team/', F('usesimple.ai-team.html')),
  'https://usesimple.ai/about-us/': page('https://usesimple.ai/about-us/', F('usesimple.ai-about-us.html')),
})

test('the old path read on saved pages returns the people the product crawl reads there, and lists every page it asked for that was never saved', async () => {
  const missed: string[] = []
  const r = await readOld(simple, missed)
  assert.deepEqual(r.people, [
    { name: 'Catheryn Li', title: 'Chief Executive Officer', email: null },
    { name: 'Zach Kamran', title: 'Chief Technology Officer', email: null },
    { name: 'Minhal Dhanjy', title: 'Head of GTM', email: null },
  ])
  assert.deepEqual(r.emails, [])
  assert.ok(missed.includes('https://usesimple.ai/contact'), JSON.stringify(missed))
  assert.ok(!missed.some(u => u in simple.responses), 'a saved page is never reported missing')
})

// A person's own address may not be committed, so the cards below stand in on the reserved example domain, in the shape
// test/strict-own-contacts-base.test.ts proves strictOwnContactCards reads.
const PROSE = '<p>We have served the community for many years and we care about every family that walks through our doors every single day.</p>'
const card = (name: string, title: string, email: string) => `<article><h2>${name}</h2><p>${title}</p><a href="mailto:${email}">${email}</a></article>`
const cards = (team: string, contact = '') => company('cards', 'company.example', {
  'https://company.example/robots.txt': noRobots('company.example'),
  'https://company.example/': page('https://company.example/', `<html><body>${PROSE}<a href="/team/">Our team</a><a href="/contact">Contact</a><a href="mailto:office@company.example">office@company.example</a></body></html>`),
  'https://company.example/team/': page('https://company.example/team/', `<html><body>${PROSE}${team}</body></html>`),
  'https://company.example/contact': page('https://company.example/contact', `<html><body>${PROSE}${contact}</body></html>`),
})
const ROBIN = card('Robin Hale', 'Office Manager', 'robin.hale@company.example')

const WHO = 'Office Manager; Owner'

test('the old path keeps a person\'s address only from that person\'s one card with a buyer title, and none when another card gives the name another title or address', async () => {
  const own = await readOld(cards(ROBIN), [], WHO)
  assert.deepEqual(own.people, [{ name: 'Robin Hale', title: 'Office Manager', email: 'robin.hale@company.example' }])
  assert.deepEqual(own.emails, ['office@company.example'])
  assert.deepEqual((await readOld(cards(ROBIN))).people, [{ name: 'Robin Hale', title: 'Office Manager', email: null }], 'a search naming no roles keeps no address')
  assert.deepEqual((await readOld(cards(ROBIN), [], 'Founder')).people, [{ name: 'Robin Hale', title: 'Office Manager', email: null }], 'not a buyer title')
  for (const other of [card('Robin Hale', 'Sales Lead', 'robin.hale@company.example'), card('Robin Hale', 'Office Manager', 'r.hale@company.example')])
    assert.deepEqual((await readOld(cards(ROBIN, other), [], WHO)).people, [{ name: 'Robin Hale', title: 'Office Manager', email: null }], other)
})

test('the old path keeps the search\'s buyer among the three people it reads, as crawlJob does, and the most senior three without roles', async () => {
  const four = cards(card('Ann Cole', 'Chief Executive Officer', 'ann.cole@company.example') + card('Raj Rao', 'Chief Technology Officer', 'raj.rao@company.example') +
    card('Kim Nolan', 'Chief Financial Officer', 'kim.nolan@company.example') + ROBIN)
  assert.deepEqual((await readOld(four)).people.map(p => p.name), ['Ann Cole', 'Raj Rao', 'Kim Nolan'])
  assert.deepEqual((await readOld(four, [], WHO)).people.map(p => p.name)[0], 'Robin Hale')
})

test('the old path keeps a mailbox printed for two named people and in the footer as the company\'s, never as either person\'s', async () => {
  const shared = 'robin.hale@company.example'
  const r = await readOld(cards(card('Robin Hale', 'Office Manager', shared) + card('Jamie Vale', 'Purchasing Director', shared) + `<footer><a href="mailto:${shared}">${shared}</a></footer>`), [], WHO)
  assert.deepEqual(r.emails, ['office@company.example', shared])
  assert.deepEqual(r.people.find(p => p.name === 'Robin Hale'), { name: 'Robin Hale', title: 'Office Manager', email: null })
})

// One company's saved page: two staff (one printed also under a short first name) with one person's own address, the company's desk,
// and its web designer's address.
const A = company('a', 'a.example', {
  'https://a.example/': page('https://a.example/', '<h2>Dana Lee</h2><p>Chief Executive Officer</p><h2>Kenneth Vale</h2><p>Principal. Call Ken Vale or write to <a href="mailto:ken@a.example">ken@a.example</a>.</p><footer>hello@a.example · site by studio@webdesigner.example</footer>'),
})
const labels: Label[] = [
  { company_id: 'a', people: [{ name: 'Dana Lee', title: 'Chief Executive Officer', email: null }, { name: 'Kenneth Vale', aliases: ['Ken Vale'], title: 'Principal', email: 'ken@a.example' }],
    company_emails: ['ken@a.example', 'hello@a.example'], other_emails: ['studio@webdesigner.example'] },
  { company_id: 'b', people: [], company_emails: ['info@b.example'], other_emails: [] },
]
const B = company('b', 'b.example', { 'https://b.example/': page('https://b.example/', '<p>Write to info@b.example</p>') })
const PAGES = new Map([['a', printed(A)], ['b', printed(B)]])

test('a reader is scored one returned person to one labelled person, by name or alias, with made-up names and addresses counted', () => {
  const rows: ReadRow[] = [{ company_id: 'a', emails: ['hello@a.example', 'studio@webdesigner.example', 'made.up@a.example'], people: [
    { name: 'Dana Lee', title: 'Co-Founder & Chief Executive Officer', email: null },
    { name: 'Ken Vale', title: 'Lawyer', email: 'hello@a.example' },
    { name: 'Dana Lee', title: 'Chief Executive Officer', email: null },
    { name: 'Pat Moss', title: 'Owner', email: null },
  ] }]
  const s = score(labels, rows, PAGES)
  assert.deepEqual(s, {
    companies: 2,
    people: { returned: 4, right: 2, titles_labelled: 2, titles_right: 1, pages_name: 1, companies_right: 1 },
    person_emails: { returned: 1, right: 0, labelled: 1, pages_print: 1, companies_right: 0 },
    emails: { returned: 3, right: 1, others: 1, pages_print: 2, companies_right: 1 },
    not_on_page: 2,
  })
  assert.equal(scoreTable([{ reader: 'r', score: s }]).split('\n')[2],
    '| r | 2 | 1 of 1 (100%) | 2 of 4 (50%) | 1 of 2 (50%) | 0 of 1 (0%) | 0 of 1 (0%) | 1 of 2 (50%) | 1 of 3 (33%) | 2 |')
})

test('a person email is right only when it is that labelled person\'s own, and a title only where the label has one', () => {
  const s = score(labels, [{ company_id: 'a', emails: [], people: [{ name: 'Kenneth Vale', title: null, email: 'KEN@a.example' }] }], PAGES)
  assert.deepEqual(s.person_emails, { returned: 1, right: 1, labelled: 1, pages_print: 1, companies_right: 1 })
  assert.deepEqual(s.emails, { returned: 1, right: 1, others: 0, pages_print: 2, companies_right: 1 })
  assert.deepEqual(s.people, { returned: 1, right: 1, titles_labelled: 1, titles_right: 0, pages_name: 1, companies_right: 1 })
  const untitled = score([{ ...labels[0], people: [{ name: 'Dana Lee', title: null, email: null }] }], [{ company_id: 'a', emails: [], people: [{ name: 'Dana Lee', title: 'Dentist', email: null }] }], PAGES)
  assert.deepEqual([untitled.people.titles_labelled, untitled.people.titles_right], [0, 0])
  assert.throws(() => score(labels, [{ company_id: 'a', emails: [], people: [] }, { company_id: 'a', emails: ['ken@a.example'], people: [] }], PAGES), /twice/)
  assert.throws(() => score(labels, [], new Map([['a', printed(A)]])), /no saved pages/)
})

test('a label naming what no saved page prints is caught; a Cloudflare-hidden address and a structured-data name count as printed, a name or address inside another address does not', () => {
  const hidden = company('h', 'company.example', {
    'https://company.example/': page('https://company.example/', '<p>Jamie Vale, Purchasing Director</p><a href="/cdn-cgi/l/email-protection#5a353c3c33393f1a3935372a3b3423743f223b372a363f">[email&#160;protected]</a><p>robin.hale@company.example</p>' +
      '<script type="application/ld+json">{"@type":"Organization","employee":{"@type":"Person","name":"Sam Park","jobTitle":"Owner"}}</script><script>var lead = "Pat Moss"</script>'),
  })
  const label = (people: string[], company_emails: string[]): Label => ({ company_id: 'h', people: people.map(name => ({ name, title: null, email: null })), company_emails, other_emails: [] })
  assert.deepEqual(unprinted(label(['Jamie Vale'], ['office@company.example', 'robin.hale@company.example']), printed(hidden)), { names: 0, addresses: 0 })
  assert.deepEqual(unprinted(label(['Robin Hale', 'Pat Moss'], ['sales@company.example', 'hale@company.example']), printed(hidden)), { names: 2, addresses: 2 })
  assert.deepEqual(unprinted(label(['Sam Park'], []), printed(hidden)), { names: 0, addresses: 0 })
  assert.deepEqual(unprinted({ ...label([], []), people: [{ name: 'Jamie Vale', aliases: ['Jay Vale'], title: null, email: null }] }, printed(hidden)), { names: 1, addresses: 0 })
})
