// #1910: the companies that fit a search come from open business data in one go, are on screen before any research, stay there when
// the research fails, and are what the research works through instead of hunting for companies on the web. The company rows are a
// recorded answer of ops/company_base.py (release 2026-12-16.0) with its emails and phones replaced. No network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'
import { SpendAccountingFailed, SpendRefused } from '../lib/llm/spend-guard.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { readCompanyList } from '../lib/scan/company-list-store.ts'
import { saveCompanyList, saveLiveProgress } from '../lib/scan/runner.ts'
import { chosenKinds, companyList, companyPage, findCompanies, kindSamples, kindsCheckPrompt, kindsPrompt, type CompanyList } from '../lib/search/company-base.ts'
import { resolvePlace } from '../lib/search/free-buyer-lanes.ts'
import { companyEventDayPlan } from '../lib/discover/company-event-plan.ts'

process.env.DAZL_BUYER_RESEARCH_AGENT = '1'
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.DAZL_GATEWAY_OUTAGE_WAIT_MS = '0'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const { readableSite, runHermesDiscovery, GATEWAY_SLOTS } = await import('../lib/search/hermes-search.ts')
const { LEASE_RENEW_MS } = await import('../lib/search/list-team-read.ts')
const { fetchPageDetailed } = await import('../lib/scan/fetch-page.ts')

const recorded = JSON.parse(readFileSync(new URL('./fixtures/company-list-1910.json', import.meta.url), 'utf8')) as { id: string; release: string; total: number; rows: Record<string, unknown>[] }
const TREE = 'food_and_drink(restaurant(pizza_restaurant)),health_care(physical_therapy),services_and_business(caterer,property_management)'
const place = { boundingbox: ['43.05', '43.47', '-80.25', '-79.62'], address: { country_code: 'ca' }, geojson: { type: 'Polygon', coordinates: [[[-80.2, 43.1], [-79.7, 43.1], [-79.7, 43.4], [-80.2, 43.1]]] } }
const quiet = async <T>(work: () => Promise<T>): Promise<T> => { const { info, warn, error } = console; console.info = console.warn = console.error = () => {}; try { return await work() } finally { Object.assign(console, { info, warn, error }) } }

test('the model chooses only among the kinds the data has, and a rival kind never cancels a chosen one', () => {
  const got = chosenKinds({ buyer_categories: ['restaurant', 'invented_kind', 'restaurant', 5], seller_categories: ['caterer', 'restaurant', 'also_invented'], independent_only: true, places: ['Dubai, United Arab Emirates'] }, TREE)
  assert.deepEqual(got, { buyers: ['restaurant'], rivals: ['caterer'], independent: true, places: ['Dubai, United Arab Emirates'] })
  assert.deepEqual(chosenKinds('nonsense', TREE).buyers, [])
})

test('the question holds the brief and the real kinds, and fits the gateway with the longest tree the service sends', () => {
  const prompt = kindsPrompt({ query: 'q'.repeat(500), offer: 'o'.repeat(300), location: 'Hamilton', market: { country: 'CA' } }, 'x'.repeat(24_000))
  assert.ok(Buffer.byteLength(prompt) < 32_000)
})

test('a place anywhere is resolved to its own boundary and country', async () => {
  const got = await resolvePlace('Boundary Fixture Town, Ontario, Canada', undefined, async () => Response.json([place]))
  assert.deepEqual(got, { box: [43.05, -80.25, 43.47, -79.62], country: 'CA', shape: place.geojson })
  assert.equal(await resolvePlace('Nowhere At All', undefined, async () => Response.json([])), null)
})

async function find(reply: unknown, input: Partial<Parameters<typeof findCompanies>[0]> = {}, where: unknown = place) {
  let sent: Record<string, unknown> | null = null
  const got = await quiet(() => findCompanies({ query: 'Property managers', location: 'fixture', market: { country: 'CA' }, ...input }, { ask: async () => reply, fetch: async (url, init) => {
    const u = new URL(String(url))
    if (u.hostname.includes('nominatim')) return Response.json([where])
    if (u.pathname === '/companies/categories') return Response.json({ release: recorded.release, tree: TREE })
    sent = JSON.parse(String(init!.body)); return Response.json({ ...recorded, kept: recorded.total, with_website: 40, with_email: 20 })
  } }))
  return { got, sent: sent as Record<string, unknown> | null }
}

test('one search asks for its kinds inside the real boundary, without the seller, its rivals or companies already found', async () => {
  const { got, sent } = await find({ buyer_categories: ['property_management'], seller_categories: ['caterer'], independent_only: false, places: ['Fixture One, Ontario, Canada'] }, { exclude: ['Known Company'], excludeSites: ['https://www.seller.example/about', null] })
  assert.deepEqual(sent, { categories: ['property_management'], exclude_categories: ['caterer'], independent_only: false, places: [{ box: [43.05, -80.25, 43.47, -79.62], country: 'CA', shape: place.geojson }], first: 400, exclude_names: ['Known Company'], exclude_hosts: ['seller.example'] })
  assert.equal(got!.list.total, recorded.total)
  assert.equal(got!.best.length, recorded.rows.length)
})

test('no list is made for private buyers, an unstated place, or a same-named town in another country', async () => {
  for (const [reply, where] of [[{ buyer_categories: [], places: ['Fixture Two'] }, place], [{ buyer_categories: ['restaurant'], places: [] }, place], [{ buyer_categories: ['restaurant'], places: ['Fixture Three'] }, { ...place, address: { country_code: 'us' } }]] as const) {
    const { got, sent } = await find(reply, {}, where)
    assert.equal(got, null); assert.equal(sent, null)
  }
})

// #2672: "Every company shown is a software (SaaS) company: no IT repair or IT services shops." Live, a request for funded software
// companies in Toronto that are hiring took the directory kinds for IT companies and software development, and the list the search
// host made for it put 40 businesses of the IT companies kind first, most of them managed IT service shops. The tree is the
// release's own path for each kind (2026-12-16.0); the businesses are in that list's order and kinds, with names and websites replaced.
const SAAS = { query: 'Series A SaaS companies in Toronto that are hiring', offer: 'Outbound marketing for B2B software firms', location: null, market: { country: 'CA' } }
const SAAS_TREE = 'health_care(outpatient_care_facility(dental_clinic(general_dentistry))),services_and_business(corporate_or_business_office(information_technology_company,telecommunications_company),technical_service(it_service_and_computer_repair(it_consultant),software_development))'
const business = (category: string, n: number) => ({ id: `${category}-${n}`, name: `${category.replace(/_/g, ' ')} ${n}`, category, website: `https://${category.replace(/_/g, '-')}-${n}.example/`, own_site: true,
  listed_email: null, listed_phone: null, address: null, city: 'Toronto', region: 'ON', country: 'CA', locations: 1, sources: ['meta'], site: null, team: null })
const saasRows = [...Array.from({ length: 40 }, (_, i) => business('information_technology_company', i + 1)), ...Array.from({ length: 12 }, (_, i) => business('software_development', i + 1))]

// answers: the model's answer to each question in turn, or what it does instead. first: how many of its rows the search host sends
// with a list (FOR_RESEARCH in company-base.ts asks it for 400).
async function findChecked(answers: unknown[], { first = 400, signal = undefined as AbortSignal | undefined, primaryExclusions = true, alternatePath = false, primaryPrecedence = false } = {}) {
  const asked: string[] = [], hostAsked: string[][] = [], hostExcluded: string[][] = [], hostPrimaryExcluded: string[][] = []
  const got = await quiet(() => findCompanies(SAAS, { signal, ask: async prompt => { asked.push(prompt); const a = answers[asked.length - 1]; return typeof a === 'function' ? a() : a }, fetch: async (url, init) => {
    const u = new URL(String(url))
    if (u.hostname.includes('nominatim')) return Response.json([place])
    if (u.pathname === '/companies/categories') return Response.json({ release: '2026-12-16.0', tree: SAAS_TREE, primary_category_exclusions: primaryExclusions, primary_category_precedence: primaryPrecedence })
    const { categories, exclude_categories, exclude_primary_categories = [], primary_category_precedence } = JSON.parse(String(init!.body)) as {
      categories: string[]; exclude_categories: string[]; exclude_primary_categories?: string[]; primary_category_precedence?: boolean
    }
    hostAsked.push(categories)
    hostExcluded.push(exclude_categories)
    hostPrimaryExcluded.push(exclude_primary_categories)
    const rows = alternatePath ? [saasRows[0], ...saasRows.slice(40, 43)] : saasRows
    const kept = rows.flatMap(row => {
      const path = row.category === 'information_technology_company'
        ? ['services_and_business', alternatePath ? 'technical_service' : 'corporate_or_business_office', row.category]
        : ['services_and_business', 'technical_service', row.category]
      const alternates = row.id === 'software_development-1' ? ['information_technology_company'] : []
      const matched = path.filter(kind => categories.includes(kind))
      const last = path.filter(kind => categories.includes(kind) || exclude_primary_categories.includes(kind)).at(-1)
      const refused = primary_category_precedence ? !last || !categories.includes(last) : path.some(kind => exclude_primary_categories.includes(kind))
      return matched.length && !refused && ![...path, ...alternates].some(kind => exclude_categories.includes(kind))
        ? [{ ...row, ...(alternatePath || primaryPrecedence ? { matched_categories: matched } : {}) }] : []
    })
    return Response.json({ id: String(hostAsked.length).repeat(24), release: '2026-12-16.0', total: kept.length, kept: kept.length, with_website: kept.length, with_email: 0, rows: kept.slice(0, first) })
  } }))
  return { got, asked, hostAsked, hostExcluded, hostPrimaryExcluded }
}
const chosenLive = { buyer_categories: ['information_technology_company', 'software_development'], seller_categories: [], independent_only: false, places: ['Toronto, Ontario, Canada'] }

test('a chosen kind whose first businesses are not the customer asked for leaves the list before it is shown (#2672)', async () => {
  const { got, asked, hostAsked } = await findChecked([chosenLive, { ...chosenLive, buyer_categories: ['software_development'] }])
  assert.equal(asked.length, 2, 'the choice is checked once')
  const shown = JSON.parse(/\nKINDS: (.*)$/.exec(asked[1])![1]) as { kind: string; businesses: string[] }[]
  assert.deepEqual(shown, [
    { kind: 'information_technology_company', businesses: Array.from({ length: 8 }, (_, i) => `information technology company ${i + 1} (information-technology-company-${i + 1}.example)`) },
    { kind: 'software_development', businesses: Array.from({ length: 8 }, (_, i) => `software development ${i + 1} (software-development-${i + 1}.example)`) },
  ], 'each kind is checked by its own first businesses, best first, however many of another kind come before them')
  assert.ok(asked[1].includes(JSON.stringify(SAAS.query)), 'the check holds the request')
  assert.deepEqual(hostAsked, [['information_technology_company', 'software_development'], ['software_development']])
  assert.deepEqual(got!.list.kinds, ['software_development'])
  assert.equal(got!.list.total, 12)
  assert.deepEqual(new Set(got!.best.map(c => c.category)), new Set(['software_development']), 'no business of the refused kind is shown or researched')
})

test('no list is shown when no chosen kind is the customer asked for, and a kept choice reads the list once (#2672)', async () => {
  const none = await findChecked([chosenLive, { ...chosenLive, buyer_categories: [] }])
  assert.equal(none.got, null)
  assert.equal(none.hostAsked.length, 1)
  const kept = await findChecked([chosenLive, chosenLive])
  assert.deepEqual(kept.hostAsked, [chosenLive.buyer_categories])
  assert.equal(kept.got!.list.total, saasRows.length)
})

test('a check that fails or answers what is not a choice leaves the list as chosen, and a stopped search stays stopped (#2672)', async () => {
  for (const answer of [
    'not an answer',
    { buyer_categories: 'software_development' },
    { buyer_categories: [null] },
    { buyer_categories: ['general_dentistry'] },
    () => { throw new Error('model_response_invalid') },
  ]) {
    const { got, hostAsked } = await findChecked([chosenLive, answer])
    assert.deepEqual(hostAsked, [chosenLive.buyer_categories])
    assert.deepEqual(got!.list.kinds, chosenLive.buyer_categories)
  }
  const stop = new AbortController()
  await assert.rejects(findChecked([chosenLive, () => { stop.abort(); throw new Error('search_stopped') }], { signal: stop.signal }), /search_stopped/)
  const duringAnswer = new AbortController()
  const reason = new Error('cancelled_while_settling_answer')
  await assert.rejects(findChecked([chosenLive, () => {
    duringAnswer.abort(reason)
    return chosenLive
  }], { signal: duringAnswer.signal }), error => error === reason)
})

test('a directory classifier cannot treat a spend stop as an optional failure (#2672)', async () => {
  const errors = [new SpendRefused('scan_spend_cap'), new SpendAccountingFailed(new Error('test')), new Error('accounting_uncertain'), new Error('provider_rejected')]
  for (const error of errors) {
    await assert.rejects(findChecked([chosenLive, () => { throw error }]), thrown => thrown === error)
  }
})

test('a kind none of whose businesses the host sent with the list stays chosen, as it cannot be checked (#2672)', async () => {
  const { got, asked, hostAsked } = await findChecked([chosenLive, { ...chosenLive, buyer_categories: [] }], { first: 40 })
  assert.deepEqual(JSON.parse(/\nKINDS: (.*)$/.exec(asked[1])![1]).map((s: { kind: string }) => s.kind), ['information_technology_company'])
  assert.deepEqual(hostAsked, [chosenLive.buyer_categories, ['software_development']])
  assert.equal(got!.list.total, 12)
})

test('a refused directory kind cannot return through a retained parent (#2672)', async () => {
  const parent = 'corporate_or_business_office', child = 'information_technology_company', software = 'software_development'
  const initial = { ...chosenLive, buyer_categories: [parent, child, software] }
  const selection = { ...chosenLive, buyer_categories: [parent, software] }
  const { got, asked, hostAsked, hostExcluded, hostPrimaryExcluded } = await findChecked([initial, selection])
  const samples = JSON.parse(/\nKINDS: (.*)$/.exec(asked[1])![1]) as { kind: string }[]
  assert.deepEqual(samples.map(sample => sample.kind), [parent, child, software])
  assert.deepEqual(hostAsked, [[parent, child, software], [parent, software]])
  assert.ok(got!.best.some(row => row.id === 'software_development-1'), 'a classifier refusal does not apply to alternate category tags')
  assert.deepEqual(hostExcluded, [[], []])
  assert.deepEqual(hostPrimaryExcluded, [[], [child]])
  assert.deepEqual(new Set(got!.best.map(row => row.category)), new Set([software]))

  const keptChild = await findChecked([initial, { ...chosenLive, buyer_categories: [child, software] }])
  assert.deepEqual(keptChild.hostAsked, [[parent, child, software], [child, software]])
  assert.deepEqual(keptChild.hostExcluded, [[], []], 'a refused parent must not exclude an explicitly retained child')
  assert.equal(keptChild.got!.list.total, saasRows.length)

  const olderHost = await findChecked([initial, selection], { primaryExclusions: false })
  assert.deepEqual(olderHost.hostAsked, [[parent, child, software], [software]])
  assert.deepEqual(olderHost.hostPrimaryExcluded, [[], []])
  assert.equal(olderHost.got!.list.total, 12)

  const rival = await findChecked([{ ...chosenLive, buyer_categories: [software], seller_categories: [child] }, { ...chosenLive, buyer_categories: [software] }])
  assert.deepEqual(rival.hostExcluded, [[child]])
  assert.equal(rival.got!.list.total, 11, 'existing seller exclusions still apply to alternate category tags')
})

test('a rejected kind cannot return under a different real parent from the advertised tree (#2672)', async () => {
  const parent = 'technical_service', child = 'information_technology_company'
  const initial = { ...chosenLive, buyer_categories: [parent, child] }
  const selection = { ...chosenLive, buyer_categories: [parent] }
  const { got, hostPrimaryExcluded } = await findChecked([initial, selection], { alternatePath: true, primaryPrecedence: true })
  assert.deepEqual(hostPrimaryExcluded, [[], [child]])
  assert.equal(got!.list.total, 3)
  assert.deepEqual(got!.best.map(row => row.id), saasRows.slice(40, 43).map(row => row.id))
})

test('the directory keeps an explicitly accepted child of a rejected parent (#2672)', async () => {
  const parent = 'corporate_or_business_office', child = 'information_technology_company'
  const initial = { ...chosenLive, buyer_categories: [parent, child] }
  const selection = { ...chosenLive, buyer_categories: [child] }
  const { got, hostPrimaryExcluded } = await findChecked([initial, selection], { primaryPrecedence: true })
  assert.deepEqual(hostPrimaryExcluded, [[], [parent]])
  assert.equal(got!.list.total, 40)
})

test('a business filed under a kind below a chosen one is checked as one of the chosen kind (#2672)', () => {
  const rows = [business('general_dentistry', 1), business('dental_clinic', 2), business('it_consultant', 3), business('not_in_the_tree', 4)]
  assert.deepEqual(kindSamples(rows, ['dental_clinic', 'software_development'], SAAS_TREE).map(s => [s.kind, s.businesses.map(b => b.id)]), [['dental_clinic', ['general_dentistry-1', 'dental_clinic-2']]])
})

test('a parent kind is sampled even when the host pruned its child from the prompt tree (#2672)', () => {
  const parent = 'technical_service'
  const pruned = { ...business('rare_kind', 1), matched_categories: [parent] }
  const unrelated = { ...business('other_rare_kind', 2), matched_categories: ['other_parent'] }
  const rows = [pruned, unrelated, business(parent, 3)]
  assert.deepEqual(kindSamples(rows, [parent], 'services_and_business(technical_service)').map(s => [s.kind, s.businesses.map(b => b.id)]),
    [[parent, [pruned.id, rows[2].id]]])
})

test('the check fits the gateway with the most kinds and the longest names a list can give (#2672)', () => {
  const long = Array.from({ length: 60 }, (_, k) => ({ kind: `kind_${k}`.padEnd(80, 'x'), businesses: Array.from({ length: 8 }, (_, i) => ({ ...business('software_development', i), name: 'é'.repeat(200), website: `https://${'a'.repeat(60)}.example/` })) }))
  const prompt = kindsCheckPrompt({ query: 'q'.repeat(500), offer: 'o'.repeat(300), skip: ['s'.repeat(300)] }, long)
  assert.ok(Buffer.byteLength(prompt) <= 32_000)
  assert.equal(JSON.parse(/\nKINDS: (.*)$/.exec(prompt)![1])[59].kind, long[59].kind, 'every kind is still checked')
})

test('a listed company carries its email only as listed: no field says it is verified, ready, dated or a person\'s', async () => {
  const [row] = (await companyPage(recorded.id, 0, 1, async () => Response.json({ rows: [{ ...recorded.rows[0], email: 'x@y.example', person: 'A Person', ready: true, date: '2026-12-01' }] })))!
  assert.deepEqual(Object.keys(row).filter(k => /mail|person|ready|date|signal/.test(k)), ['listed_email'])
  assert.ok(row.sources.length, 'the source of the record is kept')
  assert.equal(await companyPage(recorded.id, 0, 1, async () => new Response('{}', { status: 404 })), null, 'a list no longer kept is said, not shown as empty')
  const [link] = (await companyPage(recorded.id, 0, 1, async () => Response.json({ rows: [{ id: 'a', name: 'A', website: 'javascript:alert(1)' }, { id: 'b', name: 'B', website: 'https://goo.gl/maps/1', own_site: true }] })))!
  assert.equal(link.website, null)
})

// #2550: "put your crawled contacts into a search's company list rows ... only on-page, checked contacts, never guessed ones." The rows
// are a recorded answer of ops/company_base.py over its page cache of company-published pages (test/fixtures/company-site-2550.json).
test('a listed company carries the contacts its own website publishes, each with its page and the day it was read, and no other', async () => {
  const site = JSON.parse(readFileSync(new URL('./fixtures/company-site-2550.json', import.meta.url), 'utf8')) as { id: string; rows: Record<string, unknown>[] }
  const rows = (await companyPage(site.id, 0, 50, async () => Response.json({ rows: site.rows })))!
  assert.deepEqual(rows.map(r => [r.name, r.site]), [
    ['Beispiel Metall', { emails: [{ address: 'info@beispiel-metall.example', page: 'https://www.beispiel-metall.example/impressum/' }],
      phones: [{ number: '+49 (0) 3600 / 46 77 – 0', page: 'https://www.beispiel-metall.example/impressum/' }], read: '2026-12-23' }],
    ['Hotel', { emails: [{ address: 'stay@hotel.example', page: 'https://hotel.example/contact' }], phones: [{ number: '01803 555 225', page: 'https://hotel.example/contact' }], read: '2026-12-22' }],
    ['Erosion Control', { emails: [{ address: 'office@erosion.example', page: 'https://www.erosion.example/' }], phones: [{ number: '4035550022', page: 'https://www.erosion.example/' }], read: '2026-12-23' }],
    ['Not Read', null],
  ])
  // An answer that put another firm's address, or a contact from a page on another site (one of the same name under another ending
  // included: no proof of one owner), on a row shows neither; a page of its own site read over http, where only http answers, is its
  // own. One whose read day is not a day shows no site contacts at all.
  const hotel = (read: string) => companyPage(site.id, 0, 1, async () => Response.json({ rows: [{ ...site.rows[1], site: { read,
    emails: [{ address: 'bookings@partner-agency.example', page: 'https://hotel.example/contact' }, { address: 'stay@hotel.example', page: 'https://elsewhere.example/' },
      { address: 'stay@hotel.example', page: 'https://www.hotel.test/contact' }, { address: 'stay@hotel.example', page: 'http://hotel.example/contact' }],
    phones: [{ number: '01803 555 225', page: 'https://elsewhere.example/' }, { number: '01803 555 225', page: 'https://hotel.test/' }] } }] }))
  assert.deepEqual((await hotel('2026-12-22'))![0].site, { emails: [{ address: 'stay@hotel.example', page: 'http://hotel.example/contact' }], phones: [], read: '2026-12-22' })
  assert.equal((await hotel('yesterday'))![0].site, null)
})

const LIST: CompanyList = { id: 'ab'.repeat(12), release: '2026-12-16.0', total: 1389, kept: 1389, with_website: 998, with_email: 473, places: ['Hamilton, Ontario, Canada'], kinds: ['property_management'] }
const JOB = 'a'.repeat(24)
const seed = () => {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query,claimed_at) VALUES(?,'owner-a','Buyer search','offices','Oakville','running',1,'offices Oakville',CAST(strftime('%s','now') AS INTEGER))").run(JOB)
  return { db, job: { id: JOB, user_id: 'owner-a', attempts: 1 } }
}

test('the list stays with its search through later progress, a full progress record and a failed end, for its own account only', async () => {
  const { db, job } = seed()
  saveCompanyList(db, job, LIST)
  assert.equal((await readScanStatus(sqliteDb(db), 'owner-a', JOB))!.live, null, 'a list alone is not progress')
  const long = { found: 40, checking: 1, confirmed: 0, companies: Array.from({ length: 40 }, (_, i) => ({ name: `${i} `.padEnd(80, 'é"'), state: 'waiting' as const })) }
  saveLiveProgress(db, job, long)
  assert.ok((db.prepare('SELECT length(live_progress) FROM scan_jobs').pluck().get() as number) <= 6000)
  assert.ok((await readScanStatus(sqliteDb(db), 'owner-a', JOB))!.live!.companies.length > 10)
  saveCompanyList(db, { ...job, attempts: 2 }, { ...LIST, total: 1 }); saveCompanyList(db, { ...job, user_id: 'owner-b' }, { ...LIST, total: 1 })
  db.prepare("UPDATE scan_jobs SET status='failed', error='research_interrupted' WHERE id=?").run(JOB)
  assert.deepEqual(await readCompanyList(sqliteDb(db), 'owner-a', JOB), { list: LIST, running: false })
  assert.equal(await readCompanyList(sqliteDb(db), 'owner-b', JOB), undefined)
  assert.equal(companyList({ ...LIST, id: '../../etc' }), null)
})

// ---- the search itself ----
const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
// request replaces the composed request whole; kinds is the plan's signal_kinds answer (lib/discover/request-reading.ts). teamHold:
// the search host says it was asked for the list's pages and sends them only once `until` is settled. progress: the search's lease
// renewal (deps.onProgress, the runner's renew). teamAnswers: the gateway holds each team read answer until `until` is settled and
// says how many team read questions it holds and how many research questions it was asked so far (out). named: each company's own
// page names its owner, Dana Whitlock, and not their address, and the research of each company names her from it. outageAfter: the
// gateway's answer for a plan that could not answer (ops/hermes_buyer_gateway.py: 502 completion_unavailable) to every research turn
// after that many have named her.
// A listed company's own page that names its owner and prints no address.
const ownPage = (url: string) => `${recorded.rows.find(r => r.website && new URL(String(r.website)).hostname === new URL(url).hostname)?.name ?? 'The business'} is run by its owner, Dana Whitlock, from its own buildings.`
async function search(town: string, { list = true, rows = recorded.rows, planFails = false, query = 'Property managers', readyAfter = Infinity, request = '', kinds = undefined as unknown, team = false, gatewayTeam = null as boolean | null, teamSites = 6, flatPlan = false, teamHold = null as { asked: () => void; until: Promise<void> } | null, progress = undefined as (() => void) | undefined, teamAnswers = null as { out: (held: number, research: number) => void; until: Promise<void> } | null, named = false, outageAfter = Infinity, capKinds = false } = {}) {
  const chosenKindsFixture = capKinds ? Array.from({ length: 30 }, (_, index) => `fixture_kind_${index}`) : ['property_management']
  if (capKinds) rows = chosenKindsFixture.flatMap(kind => Array.from({ length: 8 }, (_, index) => ({ ...business(kind, index), name: 'é'.repeat(80) })))
  let webSearches = 0, pages = 0, saved: CompanyList | null = null, savedBeforeResearch = false, teamHeld = 0
  const teamModels = new Set<string>(), teamSaved: { website: string; people: { name: string; email: string | null }[] }[] = []
  const asked: Record<string, number> = {}, researched = new Set<string>(), opened: string[] = [], research: string[] = []
  let namedTurns = 0
  const original = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.hostname.includes('nominatim')) return Response.json([place])
    if (u.pathname === '/health') return Response.json({ ...contract, ...(flatPlan ? { codex_test: true } : {}), ...(list ? { company_kinds: 'v1' } : {}), ...((gatewayTeam ?? team) ? { team_read: 'v1', models: [contract.model, 'claude-haiku-4-5'] } : {}) })
    if (u.pathname === '/companies/categories') return list ? Response.json({ release: recorded.release, tree: capKinds ? chosenKindsFixture.join(',') : TREE }) : new Response('404', { status: 404 })
    if (u.pathname === '/companies') return Response.json({ ...recorded, kept: recorded.total, with_website: rows.length, with_email: 0, rows })
    if (u.hostname === 'search.fixture.test') {
      // The search host's own read of the listed websites (ops/list_pages.py): a team page a company, and the checked people kept.
      if (u.pathname.endsWith('/pages')) {
        if (!team) return new Response('', { status: 404 })
        const own = rows.filter(r => r.own_site).slice(0, teamSites)
        const lines = own.map(r => JSON.stringify({ company_id: r.id, name: r.name, website: r.website, status: 'read', pages: [{ url: r.website, kind: 'team',
          html: `<h3>Dana Whitlock</h3><p>Owner</p><p><a href="mailto:dana@${new URL(String(r.website)).hostname.replace(/^www\./, '')}">Email Dana</a></p>` }] })).join('\n') + '\n'
        if (!teamHold) return new Response(lines)
        teamHold.asked()
        const hold = teamHold.until
        return new Response(new ReadableStream({ async start(stream) { await hold; stream.enqueue(new TextEncoder().encode(lines)); stream.close() } }))
      }
      if (u.pathname.endsWith('/people')) { const got = JSON.parse(String(init?.body)).rows; teamSaved.push(...got); return Response.json({ kept: got.length }) }
      if (init?.method !== 'POST') return new Response('')
      const { queries } = JSON.parse(String(init.body)); webSearches += queries.length
      return Response.json(Object.fromEntries(queries.map((q: string) => [q, []])))
    }
    const body = JSON.parse(String(init?.body)), kind = body.response_kind as string
    asked[kind] = (asked[kind] ?? 0) + 1
    const say = (v: unknown) => Response.json({ text: JSON.stringify(v), model: contract.model, usage: { input_tokens: 1, output_tokens: 1 } })
    if (kind === 'buyer_team_read') {
      teamModels.add(body.model)
      if (teamAnswers) { teamHeld++; teamAnswers.out(teamHeld, asked.buyer_research_turn ?? 0); await teamAnswers.until; teamHeld-- }
      const lines = String(body.prompt).split('=== company ').slice(1).map(block => `person | ${block.split(':')[0]} | Dana Whitlock | Owner | ${/dana@[\w.-]+/.exec(block)![0]}`)
      return Response.json({ text: lines.join('\n'), model: body.model, usage: { input_tokens: 1, output_tokens: 1 } })
    }
    if (kind === 'buyer_company_kinds') {
      const selection = { buyer_categories: chosenKindsFixture, seller_categories: [], independent_only: false, places: [town] }
      return capKinds ? Response.json({ text: JSON.stringify(selection), model: contract.model, usage: { input_tokens: 1, output_tokens: 4096 } }) : say(selection)
    }
    if (kind === 'buyer_venues') return say({ venues: [] })
    if (kind === 'buyer_company_plan') return planFails ? say({ seller_category: '', buyer_types: [], search_queries: [] }) : say({ seller_category: 'window cleaning', buyer_kind: 'organisations', buyer_types: ['property managers', 'office landlords'], buyer_contacts: ['Property manager'], location: town, search_queries: ['one two', 'three four'], request_queries: [], rival_types: [], local_queries: [], ...(kinds === undefined ? {} : { signal_kinds: kinds }) })
    savedBeforeResearch ||= !!saved
    if (kind === 'buyer_research_turn') research.push(String(body.prompt))
    const prompt = String(body.prompt)
    if (named && kind === 'buyer_research_turn' && prompt.startsWith('Decide two things')) return say({ action: 'finish', queries: null, url: null, domain: null, record: { competitive_relation: 'end_buyer', located_in: town.split(',')[0], area: null, primary_business_quote: null } })
    if (named && kind === 'buyer_research_turn' && prompt.includes('BUYER: ')) {
      if (namedTurns++ >= outageAfter) return Response.json({ error: 'completion_unavailable' }, { status: 502 })
      const buyer = JSON.parse(prompt.split('BUYER: ')[1]!.split('\n')[0]!) as { company: string; evidence_url: string }
      const quote = ownPage(buyer.evidence_url)
      return say({ action: 'finish', queries: null, url: null, domain: null, record: { canonical_company: buyer.company, domain: new URL(buyer.evidence_url).hostname.replace(/^www\./, ''), person: 'Dana Whitlock', title: 'Owner', person_source_url: buyer.evidence_url, email: null, email_source_url: null, evidence_url: buyer.evidence_url, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' } })
    }
    return say({ action: 'finish', queries: null, url: null, domain: null, record: null })
  }
  try {
    const result = await quiet(() => runWithoutAccountSpend('test', () => runHermesDiscovery({ query: request || `${query} in ${town}`, offer: 'Window cleaning', market: { country: 'CA' } }, {
      apiKey: 'unused', maxUsd: capKinds ? 0.15 : Infinity, readyTarget: 5, readYield: async () => ({ ready: researched.size > readyAfter ? 5 : 0 }) as never,
      onCompanies: l => { saved = l }, onProgress: progress,
      readPage: async url => { pages++; opened.push(url); researched.add(new URL(url).hostname); return { url, title: 'Page', text: named ? ownPage(url) : 'A page about the business and its buildings.', page_age: null } },
    } as Parameters<typeof runHermesDiscovery>[1])))
    return { result, webSearches, pages, asked, researched, opened, research, saved: saved as CompanyList | null, savedBeforeResearch, teamModels, teamSaved }
  } finally { globalThis.fetch = original }
}

test('a budget-refused directory classification stops the search before more research (#2672)', async () => {
  const got = await search('Budget Fixture, Ontario, Canada', { capKinds: true })
  assert.equal(got.asked.buyer_company_kinds, 1, 'the initial question ran, the sample check never reached the provider')
  assert.equal(got.result.budget_stop?.reason, 'scan_spend_cap')
  assert.equal(got.result.stop, 'end_turn')
  assert.equal(got.saved, null)
  assert.equal(got.webSearches, 0)
  assert.equal(got.asked.buyer_research_turn ?? 0, 0)
})

test('with enough listed companies the web is not searched for companies, and research works through the list', async t => {
  const before = await search('Before Town, Ontario, Canada', { list: false })
  const after = await search('After Town, Ontario, Canada')
  t.diagnostic(`web searches hunting for companies: ${before.webSearches} without the list, ${after.webSearches} with it (its research included); companies researched: ${before.researched.size} and ${after.researched.size}`)
  assert.ok(before.webSearches > 10, 'without the list the search hunts on the web as before')
  assert.equal(before.saved, null)
  assert.equal(after.asked.buyer_candidates ?? 0, 0, 'no page is read to find companies in it')
  assert.equal(after.saved!.total, recorded.total)
  assert.ok(after.savedBeforeResearch, 'the list is saved before the first company is researched')
  assert.ok(after.researched.size >= 30 && after.researched.size <= 45, `one search takes a bounded number of them: ${after.researched.size}`)
  const own = recorded.rows.filter(r => r.own_site).map(r => new URL(String(r.website)).hostname)
  assert.ok([...after.researched].slice(0, 3).every(h => own.slice(0, 6).includes(h)), 'best first')
})

// #2550: the listed companies' team pages are read beside the research, on the small model, through the search's own question
// (its spend held and settled); the search ends once every company's checked people are back on the search host.
test('the listed companies\' team pages are read on the small model, and the search ends once their people are saved', async () => {
  const got = await search('Team Town, Ontario, Canada', { team: true })
  assert.deepEqual([...got.teamModels], ['claude-haiku-4-5'])
  assert.equal(got.teamSaved.length, Math.min(6, recorded.rows.filter(r => r.own_site).length))
  for (const read of got.teamSaved) assert.deepEqual(read.people.map(p => [p.name, p.email]), [['Dana Whitlock', `dana@${new URL(read.website).hostname.replace(/^www\./, '')}`]])
  const without = await search('Old Gateway Town, Ontario, Canada', { team: true, gatewayTeam: false })
  assert.equal(without.asked.buyer_team_read ?? 0, 0, 'a gateway that does not offer the team read is not asked it')
  assert.deepEqual(without.teamSaved, [])
})

// #2606: the research names a listed company's owner from a page that prints no address of hers, and the team read found her own
// address printed beside her name on the company's team page. The lead takes that address, cited to that page. A company whose
// team page was not read gets no address: none is made from her name.
test('a lead whose research named the person the team read checked takes their printed address; other leads get none', async () => {
  const got = await search('Named Town, Ontario, Canada', { team: true, named: true })
  const read = new Map(got.teamSaved.map(r => [new URL(r.website).hostname.replace(/^www\./, ''), r.website]))
  const named = got.result.leads.filter(l => l.person === 'Dana Whitlock')
  const joined = named.filter(l => read.has(l.domain!)), unread = named.filter(l => !read.has(l.domain!))
  assert.ok(joined.length >= 1 && unread.length >= 1, `named leads with a team read: ${joined.length}, without: ${unread.length}`)
  for (const l of joined) assert.deepEqual([l.email, l.email_source_url], [`dana@${l.domain}`, read.get(l.domain!)], l.company)
  for (const l of unread) assert.equal(l.email, null, l.company)
  // A search whose research service stops answering keeps the leads it confirmed, and they take the address too.
  const stopped = await search('Stopped Town, Ontario, Canada', { team: true, named: true, outageAfter: 12 })
  assert.equal(stopped.result.failure?.message, 'research_interrupted')
  const kept = new Map(stopped.teamSaved.map(r => [new URL(r.website).hostname.replace(/^www\./, ''), r.website]))
  const confirmed = stopped.result.leads.filter(l => l.person === 'Dana Whitlock' && kept.has(l.domain!))
  assert.ok(confirmed.length >= 1, `confirmed leads with a team read: ${confirmed.length}`)
  for (const l of confirmed) assert.deepEqual([l.email, l.email_source_url], [`dana@${l.domain}`, kept.get(l.domain!)], l.company)
})

// #2607, dazl.ai 2026-12-24: a list search of 40 companies ended two minutes after its research, reading team pages three at a
// time while the gateway's other slots stood idle. The read asks only into slots the search's research does not hold, and once
// its research is over, into every slot.
test('once the research is done, the team read asks as many questions at once as the gateway has slots', async () => {
  let most = 0, researchAtMost = -1, release = () => {}
  const until = new Promise<void>(resolve => { release = resolve })
  // A read that never holds that many would wait for ever: after twenty seconds its answers are let go and it fails below.
  const fallback = setTimeout(() => release(), 20_000)
  try {
    const sites = 40
    const got = await search('Slot Town, Ontario, Canada', { team: true, teamSites: sites, teamAnswers: { until, out: (held, research) => {
      most = Math.max(most, held)
      if (held === GATEWAY_SLOTS) { researchAtMost = research; release() }
    } } })
    assert.equal(most, GATEWAY_SLOTS, `${most} team read questions were out at once`)
    assert.equal(researchAtMost, got.asked.buyer_research_turn, 'the read took every slot only once the research had asked its last question')
    assert.equal(got.teamSaved.length, sites, 'every listed site was read')
    assert.ok(got.researched.size >= 30, `the research went on beside the read: ${got.researched.size}`)
  } finally { clearTimeout(fallback) }
})

// Searches that die mid-run (#2259): the search renews its lease (deps.onProgress) at each step of its research, and once that is
// done it waits for its team read alone. The read renews the lease itself, so a search whose read waits on a quiet host is not
// taken for a dead one.
test('a search waiting for its team read on a quiet host keeps renewing its lease', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let asked = () => {}, release = () => {}
  const reading = new Promise<void>(resolve => { asked = resolve }), until = new Promise<void>(resolve => { release = resolve })
  let renewals = 0
  const running = search('Quiet Town, Ontario, Canada', { team: true, teamHold: { asked, until }, progress: () => { renewals++ } })
  await reading
  for (let i = 0; i < 3; i++) {
    const before = renewals
    t.mock.timers.tick(LEASE_RENEW_MS)
    assert.equal(renewals, before + 1, 'each interval of the read renews the lease once')
  }
  release()
  const got = await running
  assert.equal(got.teamSaved.length, Math.min(6, recorded.rows.filter(r => r.own_site).length))
})

// Found on dazl.ai 2026-12-23: 36 of the first 50 listed sites of a search were http:// and the reader refused each one unread, so
// those companies were researched without their own website and never graded, and none could become ready.
test('a website the listings store as http is opened over https, the only kind the page reader opens', async () => {
  const none = { includeEmailLinks: true, includeNavigationLinks: true, allow: () => true, blocked: () => {} }
  assert.deepEqual(await fetchPageDetailed('http://builder.example/', async () => null, AbortSignal.timeout(1000), none), { fail: 'refused' }, 'the reader itself takes https only')
  const rows = recorded.rows.filter(r => r.own_site).slice(0, 6).map(r => ({ ...r, website: String(r.website).replace(/^https:/, 'http:') }))
  const { opened } = await search('Http Town, Ontario, Canada', { rows })
  const hosts = rows.map(r => new URL(r.website).hostname)
  const own = opened.filter(u => hosts.includes(new URL(u).hostname))
  assert.ok(own.length >= 3, `listed sites opened: ${own.length}`)
  assert.deepEqual(own.filter(u => !u.startsWith('https://')), [])
  assert.equal(readableSite('http://builder.example/about?x=1'), 'https://builder.example/about?x=1')
  assert.equal(readableSite('https://builder.example/'), 'https://builder.example/')
  assert.equal(readableSite('http://builder.example:8080/'), 'http://builder.example:8080/')
})

test('the research of the list stops once the search has the ready leads it was asked for', async () => {
  const got = await search('Enough Town, Ontario, Canada', { readyAfter: 3 })
  assert.ok(got.researched.size < 20, String(got.researched.size))
})

test('a short list is researched and the web is searched as well; a request about an event still starts on the web', async () => {
  const few = await search('Few Town, Ontario, Canada', { rows: recorded.rows.slice(0, 5) })
  assert.ok(few.webSearches > 10); assert.ok(few.researched.size >= 3)
  for (const [town, query] of [
    ['Event Town, Ontario, Canada', 'Property managers that opened in the last 90 days'],
    ['Funding Town, Ontario, Canada', 'Property managers that just raised funding'],
    ['Opening Town, Ontario, Canada', 'Property managers opening a new location'],
  ] as const) {
    const event = await search(town, { query })
    assert.ok(event.webSearches > 10, `an event request starts on the web: ${query}`)
    assert.equal(event.saved!.total, recorded.total)
  }
})

// #2250, five dazl.ai searches of 2026-12-23: '... that are hiring' named no role, so each took the list-first path and searched the web
// for nothing. A business-list entry holds no job opening and no day.
test('a request for companies that are hiring starts on the web although it names no role', async () => {
  const hiring = await search('Hiring Town, Ontario, Canada', { query: 'Property managers that are hiring' })
  assert.ok(hiring.webSearches > 10, `web searches: ${hiring.webSearches}`)
  assert.equal(hiring.saved!.total, recorded.total, 'the list is still shown')
  const not = await search('Freeze Town, Ontario, Canada', { query: 'Property managers that are not hiring' })
  assert.equal(not.asked.buyer_candidates ?? 0, 0)
  assert.ok(not.webSearches < hiring.webSearches, `no open role asked for: ${not.webSearches}`)
})

// #2084, #2257: the planner's real signal_kinds answers to two saved event requests in Japanese and Portuguese
// (fixtures/request-reading/planner-answers.json). The grammar reads no event in either.
test('#2084 an event request in another language starts on the web once the planner reads it, and its research gets the event rule', async () => {
  const answers = (JSON.parse(readFileSync(new URL('./fixtures/request-reading/planner-answers.json', import.meta.url), 'utf8')) as { answers: Record<string, { query: string; signal_kinds: unknown }> }).answers
  for (const id of ['ja-singapore-restaurants-new-outlets', 'pt-bengaluru-hospitals-new-branch']) {
    const { query, signal_kinds } = answers[id]
    const grammar = await search(`Grammar Town ${id}, Ontario, Canada`, { request: query })
    const model = await search(`Model Town ${id}, Ontario, Canada`, { request: query, kinds: signal_kinds })
    assert.ok(grammar.webSearches < 10, `without the reading it starts from the list: ${grammar.webSearches} web searches`)
    assert.ok(model.webSearches > 10, `with it the search starts on the web: ${model.webSearches} web searches`)
    assert.ok(model.research.some(p => p.includes(companyEventDayPlan())), 'its research turns have the event rule')
    assert.ok(grammar.research.length > 0 && !grammar.research.some(p => p.includes('REQUEST RULES')), 'without the reading they have none')
  }
})

test('the list is saved although the plan, and so the whole search, fails', async () => {
  const got = await search('Failed Town, Ontario, Canada', { planFails: true })
  assert.equal(got.result.stop, 'error')
  assert.equal(got.saved!.total, recorded.total)
})

// The flat plan's question allowance (search-limits.ts, set only for a benchmark run) is what the research plans for: the team
// read's questions are not the research's and take no company out of it.
test('on the flat plan the team read takes nothing from the research\'s question allowance', async () => {
  const { withChatgptTest } = await import('../lib/llm/chatgpt-test.ts')
  const sites = recorded.rows.filter(r => r.own_site).length
  const env = { DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_FLAT_PLAN_QUESTIONS: '36' }
  const before = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
  Object.assign(process.env, env)
  try {
    const off = await withChatgptTest('private', () => search('Plain Town, Ontario, Canada', { flatPlan: true }))
    const on = await withChatgptTest('private', () => search('Read Town, Ontario, Canada', { flatPlan: true, team: true, teamSites: sites }))
    assert.ok((on.asked.buyer_team_read ?? 0) >= 10, `${on.asked.buyer_team_read} team questions`)
    assert.equal(on.asked.buyer_research_turn, off.asked.buyer_research_turn)
  } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
})
