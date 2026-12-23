// #2491: a new customer's first minutes, from a real walk on dazl.ai at phone width. Each test is one finding.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { firstSearchBrief, savedWelcomeBuyer, sellerInput, welcomeBuyer, welcomeQuery, welcomeRead } from '../lib/welcome.ts'
import { saveIntroduction, takeIntroduction } from '../lib/landing-intro.ts'
import { icpFromWebsite } from '../lib/scan/icp-from-site.ts'
import { completeOffer } from '../lib/scan/play-offer-text.ts'
import { WAITING_LIST_COPY } from '../lib/scan/waiting-list-copy.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'

const code = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8')
// Three ordinary sentences, 262 characters.
const THREE = 'We look after the outside of shops, offices and apartment buildings for owners who do not have their own staff. Our crews work early so nobody is disturbed, and every visit is photographed. Most customers stay with us for years and add more buildings as they grow.'
const DRAFT = { summary: 'Building owners without their own staff.', who: ['Property managers'], industries: [], sizes: [], where: [], signals: [], exclude: [] }

// The operator's link answers with `answer`; nothing leaves the process.
async function readDescription(description: string, answer: unknown) {
  const link = 'http://127.0.0.1:48911/api/hermes/analyze'
  const set = { HERMES_GATEWAY_URL: link, DAZL_HERMES_GATEWAY_TOKEN: 'link-token', DAZL_HERMES_SEARCH: '1' } as Record<string, string>
  const before = Object.keys(set).map(k => [k, process.env[k]] as const)
  Object.assign(process.env, set)
  let prompt = ''
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    if (String(url).includes('/health')) return Response.json({ completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, subscription_auth: true })
    prompt = JSON.parse(String(init?.body)).prompt
    return Response.json({ response: JSON.stringify(answer), model: 'claude-sonnet-4-6', usage: { input_tokens: 900, output_tokens: 200 }, stop_reason: 'end_turn' })
  }) as unknown as typeof fetch
  const db = new Database(':memory:'); migrateAllSqlite(db)
  try { return { out: await icpFromWebsite(db, 'A', { description }, { fetchImpl }), prompt } }
  finally { for (const [k, v] of before) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}

test('a three-sentence description is accepted, on the home page and in setup, and the limit is said with the count', () => {
  assert.deepEqual(sellerInput(THREE), { description: THREE })
  const data = new Map<string, string>()
  const tab = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v) }, removeItem: (k: string) => { data.delete(k) } }
  assert.ok(saveIntroduction(tab, THREE)); assert.equal(takeIntroduction(tab), THREE)
  assert.ok('description' in sellerInput('a '.repeat(299) + 'ab'), '600 characters fit')
  const over = sellerInput('ab '.repeat(200) + 'ab')
  assert.ok('error' in over); assert.match(over.error, /602 characters.*600/)
})

test('a long description is read whole and stored as one short line that a search accepts', async () => {
  const { out, prompt } = await readDescription(THREE, { sells: 'Exterior building care for owners without their own staff', draft: DRAFT })
  assert.ok('icp' in out, JSON.stringify(out))
  assert.equal(out.sells, 'Exterior building care for owners without their own staff')
  assert.ok(prompt.includes(THREE), 'every sentence reaches the suggestion')
  // no line from the model: the leading whole sentence, never part of a word
  const bare = (await readDescription(THREE, { draft: DRAFT })).out
  assert.ok('icp' in bare); assert.equal(bare.sells, THREE.slice(0, THREE.indexOf('.') + 1)); assert.ok(completeOffer(bare.sells))
  // a short one stays in the seller's own words
  const short = (await readDescription('I run a translation studio', { sells: 'Translation', draft: DRAFT })).out
  assert.ok('icp' in short); assert.equal(short.sells, 'I run a translation studio')
})

test('#2491 a place is named once in the suggested audience', () => {
  const audience = (who: string[], where: string[], industries: string[] = []) => {
    const read = welcomeRead({ sells: 'Exterior building care', icp: { ...DRAFT, who, where, industries } })!
    const query = welcomeQuery(read)!
    assert.ok(savedWelcomeBuyer(welcomeBuyer(read, query), welcomeBuyer(read, query))); assert.ok(firstSearchBrief(read, query))
    return query
  }
  assert.equal(audience(['Homeowners in Hamilton, Ontario', 'Property managers based in Hamilton, Ontario'], ['Hamilton, Ontario']), 'Homeowners and Property managers, Hamilton, Ontario')
  assert.equal(audience(['Porto hotels', 'Restaurants (Porto)', 'Cafes near Porto'], ['Porto, Portugal', 'Porto']), 'Hotels, Restaurants and Cafes, Porto, Portugal')
  assert.equal(audience(['Clinics in Lyon and Nice', 'Clinics'], ['Lyon', 'Nice'], ['Healthcare in Lyon']), 'Clinics in Healthcare, Lyon and Nice')
  assert.equal(audience(['Cliniques à Lyon'], ['Lyon']), 'Cliniques, Lyon')
  // dazl.ai, 2026-12-23: the place sat in front of "who ...", and was said again on the Where line
  assert.equal(audience(["Employers in Kingston who want to support staff who cycle", "Residents of apartment buildings in Kingston, Ontario who commute by bicycle"], ["Kingston, Ontario"]), "Employers who want to support staff who cycle and Residents of apartment buildings who commute by bicycle, Kingston, Ontario")
  // a comma before the clause does not bring the repeat back
  assert.equal(audience(["Employers in Kingston, who support cycling"], ["Kingston"]), "Employers, who support cycling, Kingston")
  assert.equal(audience(["Residents in Kingston, Ontario, who commute"], ["Kingston, Ontario"]), "Residents, who commute, Kingston, Ontario")
  assert.equal(audience(["Alumni of Porto who run cafes"], ["Porto"]), "Alumni of Porto who run cafes, Porto")
  // a place that is part of a name, or that the audience does not end with, stays
  assert.equal(audience(['New York Times subscribers', 'Hotels in Rome'], ['New York']), 'New York Times subscribers and Hotels in Rome, New York')
  assert.equal(audience(['Homeowners in Hamilton'], []), 'Homeowners in Hamilton')
})

test('only signals with a public source are suggested, from a description and from a website', async () => {
  const signals = [
    { event: 'Company posted a facilities manager job', found_in: 'job_post' },
    { event: 'Visibly dirty or streaked windows', found_in: 'none' },
    { event: 'Seasonal requests', found_in: 'spring' },
    { event: 'Building permit issued for a new location', found_in: 'permit_or_licence' },
    { event: 'No source given' },
  ]
  const { out, prompt } = await readDescription('I clean buildings', { sells: 'x', draft: { ...DRAFT, signals } })
  assert.ok('icp' in out, JSON.stringify(out))
  assert.deepEqual(out.icp.signals, ['Company posted a facilities manager job', 'Building permit issued for a new location'])
  assert.match(prompt, /found_in/); assert.match(prompt, /must visit to see/)
  const { fitPromptBytes, readProfileAnswer } = await import('../lib/scan/icp-from-site.ts')
  assert.match(fitPromptBytes('a.example', [{ url: 'https://a.example/', kind: 'home', title: 'A', text: 'We sell' }]), /found_in[\s\S]*must visit to see/)
  const cut = readProfileAnswer(JSON.stringify({ sells: 'x', draft: { ...DRAFT, signals } }).slice(0, -1) + ',"offers":[{"na', 'max_tokens', 700)
  assert.ok(cut.ok); assert.equal(cut.icp.signals.length, 2, 'an answer cut off at the limit follows the same rule')
})

test('setup and the waiting list say nothing about a website or leads a new account does not have', () => {
  assert.doesNotMatch(WAITING_LIST_COPY, /leads/i)
  assert.match(WAITING_LIST_COPY, /Nothing was started or charged\./)
  const page = code('app/app/welcome/welcome-client.tsx')
  assert.doesNotMatch(page, /any saved website/)
  assert.match(page, /\{typed && savedWebsite && <p/)
})

test('the line under the search box and the saved line never end inside a word', async () => {
  const { clipWords, offerLabel, offerLine } = await import('../lib/offer-line.ts')
  // the shape stored on dazl.ai: 150 characters, ending in part of a word
  const stored = 'Exterior care for shops, offices, schools and apartment buildings across the region, on a schedule, for property managers, commercial building owners and hom'.slice(-150)
  const label = offerLabel(stored)
  assert.ok(label.length <= 80 && label.endsWith('…'))
  assert.ok(stored.startsWith(label.slice(0, -1))); assert.match(stored[label.length - 1], /[\s,]/)
  assert.equal(offerLabel('Booking software for clinics'), 'Booking software for clinics')
  const words = 'alpha beta gamma '.repeat(20)
  assert.ok(offerLine(words).length <= 150); assert.match(offerLine(words), /(alpha|beta|gamma)$/)
  assert.equal(offerLine('Payroll help ' + 'for growing teams '.repeat(6) + '(including year-end filing, benefits and reviews)').includes('('), false, 'an open parenthesis would be refused by the search')
  assert.equal(clipWords('清洁服务'.repeat(50), 150).length, 150, 'text without spaces is still bounded')
  assert.equal(welcomeRead({ sells: words, icp: DRAFT })!.sells, offerLine(words))
  assert.match(code('app/app/leads/app-search-start.tsx'), /\{offerLabel\(offer\)\}/)
  const panel = code('app/app/settings/sells-panel.tsx')
  assert.doesNotMatch(panel.match(/<input id="settings-sells"[^\n]*/)![0], /maxLength/, 'a pasted description is counted, not cut')
  assert.match(panel, /data-testid="settings-sells-count"/)
})

test('the confirmed address reaches the sign-in form, and nothing else is read from the answer', async () => {
  const { confirmedEmail } = await import('../app/verify/result.ts')
  assert.equal(confirmedEmail({ ok: true, email: 'ann@example.test' }), 'ann@example.test')
  for (const none of [null, {}, { email: 1 }, 'x']) assert.equal(confirmedEmail(none), '')
  assert.match(code('app/verify/page.tsx'), /<SignInForm confirmed email=\{email\} \/>/)
})

// Seen on dazl.ai 2026-12-23: a normal 270-character description led to a suggestion dazl then refused itself: "Your search and filters
// exceed 600 characters." The person had written nothing too long and could not go on.
test('dazl\'s own suggestion always continues, however long its signs and exclusions are', () => {
  const long = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} number ${i} ${'with more detail '.repeat(8)}`.trim().slice(0, 158))
  for (const [who, signals, exclude] of [[2, 2, 2], [8, 8, 6], [1, 0, 6], [1, 8, 0]]) {
    const read = welcomeRead({ sells: 'Desk assessments for offices', icp: { summary: 'They need this.', who: long(who, 'Employers'), industries: long(2, 'Industry'), where: ['Halifax, Nova Scotia'], signals: long(signals, 'A permit'), exclude: long(exclude, 'Competitors') } })!
    const query = welcomeQuery(read)!
    const brief = firstSearchBrief(read, query)
    assert.ok(brief && brief.length <= 600, `${who}/${signals}/${exclude}`)
    assert.ok(brief.startsWith(query) && query.endsWith('Halifax, Nova Scotia'), 'the place is always searched')
    const saved = welcomeBuyer(read, query)
    assert.deepEqual([saved.signals, saved.exclude], [read.signals, read.exclude], 'the saved target keeps every sign and exclusion')
  }
})
test('signs give way before exclusions, whole and from the end', () => {
  const read = welcomeRead({ sells: 'Desk assessments', icp: { summary: 'They need this.', who: ['Employers with office staff'], where: ['Halifax'], signals: ['A'.repeat(150), 'B'.repeat(150), 'C'.repeat(150), 'D'.repeat(150)], exclude: ['Competitors', 'Home users'] } })!
  const brief = firstSearchBrief(read, welcomeQuery(read)!)!
  assert.ok(brief.includes('B'.repeat(150)) && !brief.includes('D'))
  assert.ok(brief.endsWith('Competitors; Home users'))
})
