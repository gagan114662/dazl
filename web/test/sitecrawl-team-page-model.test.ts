// Orders A and D, through the real crawl (crawlSite / crawlJob) with a scripted site and a scripted model.
// A: the pages that name people are read first, and a site that calls them by its own word has its links read by text.
// D: a people page the title patterns read nobody from is read by a model, and only what the page itself prints is kept.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createJob } from '../lib/scan/store.ts'
import { crawlJob, crawlSite, type Get } from '../lib/connectors/sitecrawl.ts'
import { markCompanyFirstBudget } from '../lib/company-first/product-discovery.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'

type Model = (kind: string, prompt: string, signal?: AbortSignal) => Promise<unknown>
const doc = (body: string) => `<html><body>${body}</body></html>`
const PROSE = '<p>We have looked after working boats on this stretch of the coast for three generations, and the slip, the sheds and the chandlery are open every day that the tide allows.</p>'
const TEAM_PROSE = doc(`<h1>The yard</h1>${PROSE}<p>Since 2019 the yard has been run by Mara Quill, who is the yard foreman and sees every haul-out through herself. Moorings and bookings are with Tobin Ashgrove, our harbour master, in the office by the slip. Write to info@keelrope.example.</p>`)
function site(pages: Record<string, string>, calls: string[] = []): Get {
  return async url => { const u = new URL(url); calls.push(u.pathname); const body = pages[u.pathname]; return body === undefined ? { status: 404, body: '', finalUrl: url } : { status: 200, body, finalUrl: url } }
}
function scripted(answers: Partial<Record<string, unknown>>) {
  const asked: { kind: string; prompt: string }[] = []
  const model: Model = async (kind, prompt) => { asked.push({ kind, prompt }); const a = answers[kind]; if (a instanceof Error) throw a; return a ?? null }
  return { asked, model }
}
const crawl = (name: string, pages: Record<string, string>, model: Model | null, o: { roles?: string; budget?: number; calls?: string[] } = {}) =>
  (crawlSite as (...a: unknown[]) => ReturnType<typeof crawlSite>)(name, site({ '/robots.txt': '', ...pages }, o.calls), 0, undefined, false, undefined, undefined, o.roles, o.budget ?? 20_000, null, model)
const people = (r: Awaited<ReturnType<typeof crawlSite>>) => r.found.filter(f => f.kind === 'person').map(f => f.value).sort()
const HOME = doc(`<h1>Keel &amp; Rope</h1>${PROSE}<a href="/team">Team</a>`)

test('a team page that names its people in running prose: the model points, and the people the page prints are kept with that page as their source', async () => {
  const { asked, model } = scripted({ buyer_page_people: { people: [
    { name: 'Mara Quill', title: 'yard foreman' }, { name: 'Tobin Ashgrove', title: 'harbour master' },
    { name: 'Odette Marlow', title: 'Owner' },            // not on the page at all
    { name: 'Mara Quill', title: 'Managing Director' },   // a title the page does not print
    { name: 'Tobin Ashgrove', title: 'yard foreman' },    // both printed, but that title stands by the other person
  ] } })
  const r = await crawl('keelrope.example', { '/': HOME, '/team': TEAM_PROSE }, model, { roles: 'Yard foreman' })
  assert.deepEqual(people(r), ['Mara Quill, yard foreman', 'Tobin Ashgrove, harbour master'])
  assert.ok(r.found.filter(f => f.kind === 'person').every(f => f.url === 'https://keelrope.example/team'))
  assert.deepEqual(asked.map(a => a.kind), ['buyer_page_people'], 'one question, for the one people page; the home page links /team, so its links are not asked about')
  assert.ok(asked[0].prompt.includes('Mara Quill, who is the yard foreman') && asked[0].prompt.includes('Yard foreman'), 'the page text and the roles of the search are what the model reads')
  assert.ok(r.found.some(f => f.kind === 'email' && f.value === 'info@keelrope.example'), 'the page is still read for its contacts')
})

test('the same page without a model, or on the crawl as it was, names nobody (the patterns do not read prose)', async () => {
  assert.deepEqual(people(await crawl('keelrope-plain.example', { '/': HOME, '/team': TEAM_PROSE }, null, { roles: 'Yard foreman' })), [])
})

test('the patterns are the fast path: a page they read people from is never sent to the model', async () => {
  const cards = doc(`<h1>Team</h1>${PROSE}<div><h3>Mara Quill</h3><p>Founder</p></div><div><h3>Tobin Ashgrove</h3><p>Managing Director</p></div>`)
  const { asked, model } = scripted({ buyer_page_people: { people: [{ name: 'Tobin Ashgrove', title: 'Team' }] } })
  const r = await crawl('keelrope-cards.example', { '/': HOME, '/team': cards }, model)
  assert.deepEqual(people(r), ['Mara Quill, Founder', 'Tobin Ashgrove, Managing Director'])
  assert.deepEqual(asked, [])
})

for (const [label, answer] of [
  ['a model call that fails', new Error('model_request_failed')], ['no answer', null], ['an answer of the wrong shape', { people: 'Mara Quill, yard foreman' }],
  ['people who are not on the page', { people: [{ name: 'Odette Marlow', title: 'Owner' }, { name: 'Mara Quill', title: 'Chief Executive' }] }],
  ['a navigation label offered as a person', { people: [{ name: 'The yard', title: 'yard foreman' }] }],
] as const) test(`${label}: nobody is named, and the crawl finishes with the contacts it read`, async () => {
  const { asked, model } = scripted({ buyer_page_people: answer })
  const r = await crawl('keelrope.example', { '/': HOME, '/team': TEAM_PROSE }, model)
  assert.deepEqual(people(r), []); assert.equal(asked.length, 1); assert.equal(r.reason, 'ok')
  assert.ok(r.found.some(f => f.kind === 'email' && f.value === 'info@keelrope.example'))
})

test('only people pages are sent, and at most two a site', async () => {
  const empty = doc(`<h1>About</h1>${PROSE}${PROSE.replace('three', 'four')}`)
  const many = scripted({ buyer_page_people: { people: [] } })
  await crawl('keelrope-many.example', { '/': doc(`${PROSE}<a href="/team">Team</a><a href="/about">About</a><a href="/staff">Staff</a><a href="/people">People</a>`), '/team': empty, '/about': empty, '/staff': empty, '/people': empty }, many.model)
  assert.equal(many.asked.filter(a => a.kind === 'buyer_page_people').length, 2)
  const other = scripted({ buyer_page_people: { people: [{ name: 'Mara Quill', title: 'yard foreman' }] }, buyer_people_links: { links: [] } })
  const r = await crawl('keelrope-other.example', { '/': doc(`${PROSE}<a href="/locations">Where we are</a><a href="/careers">Work with us</a>`), '/locations': TEAM_PROSE, '/careers': TEAM_PROSE }, other.model)
  assert.equal(other.asked.filter(a => a.kind === 'buyer_page_people').length, 0, 'a locations or careers page is not a people page')
  assert.deepEqual(people(r), [])
})

test('a model that never answers is cut at the site\'s own time bound, and the page it was asked about keeps its contacts', async () => {
  const started = Date.now()
  const r = await crawl('keelrope.example', { '/': HOME, '/team': TEAM_PROSE }, () => new Promise(() => {}), { budget: 300 })
  assert.ok(Date.now() - started < 2000, `the crawl returned at its bound (${Date.now() - started} ms)`)
  assert.equal(r.stoppedBy, 'time'); assert.deepEqual(people(r), [])
  assert.ok(r.found.some(f => f.kind === 'email' && f.value === 'info@keelrope.example'))
})

test('the pages that name people are read first: the linked ones, then the same paths tried, each once', async () => {
  const calls: string[] = []
  const home = doc(`${PROSE}<a href="/kontakt">Kontakt</a><a href="/careers">Careers</a><a href="/about">About</a><a href="/team/">Team</a><a href="/locations">Locations</a>`)
  await crawl('keelrope-order.example', { '/': home, '/team/': doc(PROSE), '/about': doc(PROSE) }, null, { calls })
  assert.deepEqual(calls.slice(0, 10), ['/robots.txt', '/', '/team/', '/about', '/our-team', '/leadership', '/staff', '/contact', '/people', '/contact-us'])
  assert.ok(!calls.includes('/team'), 'the page linked as /team/ is not asked for again as /team')
  assert.equal(new Set(calls).size, calls.length, 'no path is requested twice')
  assert.ok(calls.indexOf('/kontakt') > calls.indexOf('/people') && calls.indexOf('/locations') > calls.indexOf('/people'))
})

test('a site that calls its people page by its own word: the model picks among the home page\'s links by their text, and that page is read first', async () => {
  const calls: string[] = []
  const home = doc(`<h1>Atelier Kerbrat</h1>${PROSE}<a href="/produits">Produits</a><a href="/equipe">Notre équipe</a><a href="/panier?x=1">Panier</a><a href="https://ailleurs.example/equipe">Ailleurs</a><a href="/login">Connexion</a>`)
  const equipe = doc(`<h1>Notre équipe</h1>${PROSE}<p>L'atelier est dirigé depuis 2019 par Maëlle Kerbrat, responsable de l'atelier, qui suit chaque commande elle-même avec toute son équipe de voiliers.</p>`)
  const { asked, model } = scripted({ buyer_people_links: { links: [2, 9, 0, '1', 2.5, 2] }, buyer_page_people: { people: [{ name: 'Maëlle Kerbrat', title: "responsable de l'atelier" }, { name: 'Maelle Kerbrat', title: 'Workshop manager' }] } })
  const r = await crawl('atelier-kerbrat.example', { '/': home, '/equipe': equipe, '/produits': doc(PROSE) }, model, { calls })
  assert.deepEqual(asked.map(a => a.kind), ['buyer_people_links', 'buyer_page_people'])
  assert.ok(asked[0].prompt.includes('1. Produits (/produits)') && asked[0].prompt.includes('2. Notre équipe (/equipe)'), asked[0].prompt)
  assert.ok(!/panier|ailleurs|login/i.test(asked[0].prompt), 'only the site\'s own plain pages are offered')
  assert.deepEqual(calls.slice(0, 3), ['/robots.txt', '/', '/equipe'], 'the picked page is read before any tried path')
  assert.ok(!calls.includes('/produits') || calls.indexOf('/produits') > calls.indexOf('/people'), 'a link the model did not pick gets no early read')
  assert.deepEqual(people(r), ["Maëlle Kerbrat, responsable de l'atelier"], 'kept as printed, in the page\'s own language; the translated copy is not on the page')
})

test('the links question is asked only when the home page links none of the people paths, and its answer can add no page of its own', async () => {
  const linked = scripted({ buyer_people_links: { links: [1] } })
  await crawl('keelrope-linked.example', { '/': doc(`${PROSE}<a href="/nosotros">Nosotros</a><a href="/staff">Staff</a>`), '/staff': doc(PROSE) }, linked.model)
  assert.ok(!linked.asked.some(a => a.kind === 'buyer_people_links'))
  for (const links of [[7], ['/admin'], 'all', null, [{ path: '/admin' }]]) {
    const calls: string[] = []
    const { model } = scripted({ buyer_people_links: { links } })
    await crawl('keelrope-pick.example', { '/': doc(`${PROSE}<a href="/nosotros">Nosotros</a>`) }, model, { calls })
    assert.equal(calls[2], '/team', `nothing was picked for ${JSON.stringify(links)}: the tried paths lead`); assert.ok(!calls.includes('/admin'))
  }
})

// The whole path a search takes: the scan's own roles, the site confirmed as the company's, the person stored on the lead.
const now = Date.parse('2026-11-22T09:00:00Z')
async function stored(pageModel?: Model) {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  try {
    const job = createJob(db, 'T', { business_name: 'dazl', industry: 'software', location: 'Harbour, ON' })
    db.prepare("UPDATE scan_jobs SET status='running',icp=?,run_budget=? WHERE id=?").run(JSON.stringify({ who: ['Yard foreman'] }), markCompanyFirstBudget(null), job)
    const lead = 'e'.repeat(24), source = 'https://news.example/2026/11/10/quillhaven-second-slip'
    db.prepare('INSERT INTO leads (id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(lead, job, 'Quillhaven Marine', null, 'Quillhaven Marine opened a second slip', source, 'Quillhaven Marine opened a second slip', 90, 80)
    const o = 'https://quillhaven.example'
    const pages: Record<string, string> = {
      [source]: doc('<p>Quillhaven Marine opened a second slip this month, the yard said in a statement about its plans.</p><a href="https://quillhaven.example/">Quillhaven Marine</a>'),
      [o + '/robots.txt']: 'User-agent: *\nAllow: /', [o + '/']: doc(`<h1>Quillhaven Marine</h1>${PROSE}<a href="/team">Team</a>`), [o + '/team']: TEAM_PROSE.replaceAll('keelrope.example', 'quillhaven.example'),
    }
    const get: Get = async url => ({ status: pages[url] ? 200 : 404, body: pages[url] ?? '', finalUrl: url })
    await crawlJob(db, 'T', job, { get, gapMs: 0, now, env: {}, ...(pageModel ? { pageModel } : {}) } as never)
    return (enrichmentsForLeads(db, 'T', [lead])[lead] ?? []).filter(r => r.kind === 'person').map(r => [r.value, r.source_url])
  } finally { db.close() }
}
test('a search stores the buyer a prose team page names, when the model points at a person the page prints in a role of the search', async () => {
  assert.deepEqual(await stored(async kind => kind === 'buyer_page_people' ? { people: [{ name: 'Mara Quill', title: 'yard foreman' }, { name: 'Tobin Ashgrove', title: 'harbour master' }] } : null),
    [['Mara Quill, yard foreman', 'https://quillhaven.example/team']], 'the person in the search\'s own role, not the other one')
})
test('the same search with no model, or with a model that names someone the page does not print, stores nobody', async () => {
  assert.deepEqual(await stored(), [])
  assert.deepEqual(await stored(async () => ({ people: [{ name: 'Odette Marlow', title: 'Yard foreman' }, { name: 'Mara Quill', title: 'Yard Foreman' }] })), [], 'not on the page, and not as the page prints it')
})
