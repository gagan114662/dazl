// #1589: a hiring lead carries what its job posting itself says about the work: the one sentence that states the gap the role fills,
// word for word, and the tools the posting names. The model's answer is only a claim. Each part is kept only when the proof page
// prints it, saved with the lead bound to that page, and shown on the lead's card for that page alone. The request is one of the
// issue's own fixed production searches, word for word; the company and its posting are invented, and the model and the web are
// canned, so no network is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { createQueryJob, listLeads } from '../lib/scan/store.ts'
import { claimKeyedJob, runJob, streamDiscoveryLeadProgress } from '../lib/scan/runner.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { parseLeads, type DiscoverResult, type SeenPage } from '../lib/discover/agent.ts'
import { checkLeads, type CheckedLead } from '../lib/discover/check.ts'
import { discoverPosting } from '../lib/discover/card.ts'
import { HIRING_POSTING_FIELDS } from '../lib/discover/hiring-role-plan.ts'
import { postingRows } from '../lib/discover/posting-details.ts'
import { verifyBuyerEvidence } from '../lib/search/hermes-verify.ts'
import { researchBuyer, withDatedProof } from '../lib/search/buyer-research-agent.ts'

register('./helpers/tsx-loader.mjs', import.meta.url)

const ISSUE_SEARCH = 'B2B SaaS founders in the US and Canada hiring their first SDR or salesperson'
const SELLER = 'Outbound sales training for founders'
const posted = new Date(Date.now() - 9 * 86_400_000)
const day = posted.toISOString().slice(0, 10)
const printed = posted.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
const url = 'https://ledgerline.example/careers/founding-sdr', news = 'https://news.example/ledgerline-seed-round'
const TITLE_LINE = "We're hiring a Founding Sales Development Representative (SDR)"
const GAP = 'You will be our first sales hire and will build our outbound motion from scratch.'
const postingPage: SeenPage = { url, title: 'Founding SDR at Ledgerline', page_age: null, text: [
  TITLE_LINE,
  'Ledgerline · Remote, US or Canada · Full time',
  `Posted on ${printed}`,
  'About Ledgerline',
  'Ledgerline builds month-end close software for finance teams at growing companies.',
  'About the role',
  GAP,
  'You will report to the Co-founder and CEO.',
  'Your first campaign will go live in your second week.',
  'What you will use',
  'HubSpot for pipeline, Apollo for prospecting and Gong for call reviews.',
].join('\n') }
const newsPage: SeenPage = { url: news, title: 'Ledgerline raises a seed round', page_age: null,
  text: `On ${printed}, Ledgerline raised a seed round of $3 million. Ledgerline plans to replace spreadsheets with its close software, built on HubSpot data.` }
// The model's answer for the posting, in the shape the discovery loop asks for (lib/discover/agent.ts).
const answer = (o: Record<string, unknown> = {}) => ({ company: 'Ledgerline', domain: 'ledgerline.example', signal: 'Hiring a Founding Sales Development Representative (SDR)',
  signal_date: day, evidence_url: url, evidence_quote: TITLE_LINE, stated_gap: GAP, named_tools: ['HubSpot', 'hubspot', 'Apollo', 'Gong', 'Go', 'Outreach.io', 'HubSpot'],
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high',
  why: 'Advertises its first SDR role; a founder-led team needs outbound training for that hire.', ...o })
const parsed = (o: Record<string, unknown> = {}) => parseLeads(`<json>${JSON.stringify({ leads: [answer(o)], note: null })}</json>`, 10).leads
const refuse: typeof fetch = async () => new Response('', { status: 503 })
const checkOne = async (o: Record<string, unknown> = {}, pages: SeenPage[] = [postingPage, newsPage]) => (await checkLeads(parsed(o), pages, refuse))[0]
const PROVEN = { url, stated_gap: GAP, named_tools: ['HubSpot', 'Apollo', 'Gong'] }

test('#1589 the check keeps the gap sentence and each tool only as the proof page prints them', async () => {
  const checked = await checkOne()
  assert.deepEqual([checked.proof, checked.signal_seen, checked.date], ['confirmed', true, day], 'the posting itself is a shown, dated lead')
  // A tool is kept once, exactly as the page prints it: "hubspot" is not how it is written, "Go" stands only inside "Gong" or as the
  // ordinary word in "go live", and "Outreach.io" is not on the page.
  assert.deepEqual(checked.posting_proven, PROVEN)
  const unpunctuated = await checkOne({ stated_gap: 'you will be our first sales hire and will build our outbound motion from scratch' })
  assert.equal(unpunctuated.posting_proven?.stated_gap, GAP, 'the sentence is kept as the page prints it, not as the model copied it')
  for (const stated_gap of [
    'You will be the first salesperson and build outbound from zero.',   // the gap in other words
    'build our outbound motion from scratch',                              // words cut out of the posting's sentence
    'You will be our first sales hire … from scratch.',                    // a sentence stitched with an ellipsis
    'You will own a pipeline of 400 accounts.',                            // a sentence the posting does not print
  ]) assert.deepEqual((await checkOne({ stated_gap })).posting_proven, { ...PROVEN, stated_gap: null }, stated_gap)
  assert.equal((await checkOne({ stated_gap: 'You will own a pipeline of 400 accounts.', named_tools: ['Salesforce', 'Go'] })).posting_proven, undefined, 'nothing printed, nothing kept')
})

test('#1589 a sign that is not a job posting, or a page about another company, keeps no posting details', async () => {
  const funding = await checkOne({ signal: 'Raised a seed round', evidence_url: news, evidence_quote: `On ${printed}, Ledgerline raised a seed round of $3 million.`,
    stated_gap: 'Ledgerline plans to replace spreadsheets with its close software, built on HubSpot data.', named_tools: ['HubSpot'] })
  assert.equal(funding.proof, 'confirmed')
  assert.equal(funding.posting_proven, undefined, 'a news item names a tool, but it is not a posting')
  const other = await checkOne({ company: 'Quillstone', domain: 'quillstone.example' })
  assert.equal(other.proof, 'company_not_on_page')
  assert.equal(other.posting_proven, undefined)
})

test('#1589 research keeps the details with their own page: moved to another page they go, on the same page they are proved again', async () => {
  const checked = await checkOne()
  const pages = [postingPage, newsPage]
  const moved = await verifyBuyerEvidence(checked, pages, { competitive_relation: 'end_buyer', evidence_url: news, evidence_quote: `On ${printed}, Ledgerline raised a seed round of $3 million.`, signal: 'Raised a seed round', signal_date: day })
  assert.equal(moved.evidence_url, news)
  assert.equal(moved.posting_proven, undefined, 'the posting\'s gap and tools do not follow the lead to a news page')
  assert.deepEqual(postingRows(moved), [])
  const hireNews = 'https://news.example/ledgerline-first-sales-hire', HIRE_LINE = `On ${printed}, Ledgerline said it is hiring its first salesperson, who will work in HubSpot.`
  const toHireNews = await verifyBuyerEvidence(checked, [...pages, { url: hireNews, title: 'Ledgerline is hiring', page_age: null, text: HIRE_LINE }],
    { competitive_relation: 'end_buyer', evidence_url: hireNews, evidence_quote: HIRE_LINE, signal: 'Hiring its first salesperson', signal_date: day })
  assert.deepEqual([toHireNews.evidence_url, toHireNews.proof], [hireNews, 'confirmed'])
  assert.equal(toHireNews.posting_proven, undefined, 'a news item about the hire is not the posting, so the tools the posting named are not shown as its words')
  assert.deepEqual(postingRows({ ...moved, posting_proven: checked.posting_proven }), [], 'the posting\'s proof saves nothing for a lead that cites the news page')
  assert.deepEqual(postingRows({ ...checked, proof: 'company_not_on_page' }), [], 'a page that no longer confirms the lead saves nothing from it')
  const funding = await checkOne({ signal: 'Raised a seed round', evidence_url: news, evidence_quote: `On ${printed}, Ledgerline raised a seed round of $3 million.` })
  assert.equal(withDatedProof(checked, funding).posting_proven, undefined, 'a dated news item that replaces the posting as proof leaves the posting\'s details behind')
  assert.deepEqual(withDatedProof(funding, checked).posting_proven, PROVEN, 'a dated posting that replaces another proof brings its own details')
  const same = await verifyBuyerEvidence(checked, pages, { competitive_relation: 'end_buyer', evidence_url: url, evidence_quote: TITLE_LINE, signal: TITLE_LINE, signal_date: day })
  assert.deepEqual(same.posting_proven, PROVEN, 'an answer that says nothing new keeps what the same page proved')
  const stale = await verifyBuyerEvidence({ ...checked, posting_proven: { url, stated_gap: 'You will own a pipeline of 400 accounts.', named_tools: ['Salesforce'] } }, pages,
    { competitive_relation: 'end_buyer', evidence_url: url, evidence_quote: TITLE_LINE, signal: TITLE_LINE, signal_date: day, stated_gap: null, named_tools: [] })
  assert.deepEqual(stale.posting_proven, PROVEN, 'a proof handed in is read again from the page, never taken as it came')
})

test('#1589 the research turn is asked for both fields, and keeps what the posting prints', async () => {
  const prompts: string[] = []
  const seed = { company: 'Ledgerline', domain: null, person: null, title: null, email: null, email_source_url: null, person_source_url: null, linkedin_url: null,
    signal: 'Hiring a Founding Sales Development Representative (SDR)', signal_date: null, why: 'first sales hire', evidence_url: url, evidence_quote: null, proof: 'listed', confidence: 'medium' } as unknown as CheckedLead
  const record = { domain: 'ledgerline.example', person: null, title: null, email: null, evidence_url: url, evidence_quote: TITLE_LINE, signal: TITLE_LINE, signal_date: day,
    stated_gap: GAP, named_tools: ['HubSpot', 'Apollo', 'Gong', 'Outreach.io'], why: 'first sales hire', competitive_relation: 'end_buyer', status: 'not_publicly_found' }
  const lead = await researchBuyer(seed, { location: 'US and Canada', offer: SELLER, roles: ['Co-founder'], brief: ISSUE_SEARCH }, {
    search: async () => [], read: async u => [postingPage, newsPage].find(p => p.url === u) ?? null, mx: async () => true, publish: () => {},
    initialEvidence: [postingPage, newsPage],
    ask: async prompt => { prompts.push(prompt); return { action: 'finish', record } },
  })
  assert.ok(prompts[0].includes(HIRING_POSTING_FIELDS))
  assert.ok(prompts[0].includes('evidence_url,evidence_quote,stated_gap,named_tools,signal,'), 'the answer shape carries the two fields')
  assert.deepEqual(lead.posting_proven, PROVEN)
  const plain: string[] = []
  await researchBuyer(seed, { location: 'US and Canada', offer: SELLER, roles: ['Co-founder'], brief: 'B2B SaaS companies in the US and Canada' }, {
    search: async () => [], read: async () => null, mx: async () => true, publish: () => {},
    ask: async prompt => { plain.push(prompt); return { action: 'finish', record: null } },
  }).catch(() => {})
  assert.ok(plain.length > 0 && !plain[0].includes('stated_gap') && !plain[0].includes(HIRING_POSTING_FIELDS), 'a request that is not about hiring is not asked')
})

const running = (db: Database.Database, query: string) => {
  const id = createQueryJob(db, 'T', { query, seller: SELLER })
  db.prepare("UPDATE scan_jobs SET status='running', attempts=1 WHERE id=?").run(id)
  return { id, job: db.prepare('SELECT * FROM scan_jobs WHERE id=?').get(id) as Parameters<typeof streamDiscoveryLeadProgress>[1] }
}
type Saved = { id: string; source_kind: string | null; source_url: string | null }
const savedRows = (db: Database.Database, id: string) => {
  const [lead] = listLeads(db, 'T', id, 50, false) as Saved[]
  const enrichments = (enrichmentsForLeads(db, 'T', [lead.id]) as Record<string, { connector: string; kind: string; value: string; label: string; source_url: string | null }[]>)[lead.id] ?? []
  return { lead: { ...lead, enrichments }, posting: enrichments.filter(e => e.kind === 'stated_gap' || e.kind === 'named_tool').map(e => [e.kind, e.value, e.label, e.source_url]) }
}
const SAVED = [
  ['stated_gap', GAP, 'gap stated in the job posting, word for word', url],
  ['named_tool', 'HubSpot', 'tool named in the job posting', url],
  ['named_tool', 'Apollo', 'tool named in the job posting', url],
  ['named_tool', 'Gong', 'tool named in the job posting', url],
]

test('#1589 a lead saved as its research finishes keeps the proved details, and its card shows them for its own page only', async () => {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  const { id, job } = running(db, ISSUE_SEARCH)
  const researched = (c: CheckedLead): CheckedLead => ({ ...c, contact_research: { reason: 'not_publicly_found', pages_read: 1, team_pages_read: 0, linkedin_match: false } })
  streamDiscoveryLeadProgress(db, job, researched(await checkOne()))
  const { lead, posting } = savedRows(db, id)
  assert.deepEqual(posting, SAVED)
  assert.deepEqual(discoverPosting(lead), { gap: GAP, tools: ['HubSpot', 'Apollo', 'Gong'] })
  assert.equal(discoverPosting({ ...lead, source_url: news }), null, 'a card citing another page shows nothing from this one')
  const { PostingDetails } = await import('../app/app/leads/field-provenance.tsx')
  const card = renderToStaticMarkup(createElement(PostingDetails, { lead }))
  assert.match(card, /data-testid="posting-gap">“You will be our first sales hire and will build our outbound motion from scratch\.”</)
  assert.match(card, /data-testid="posting-tools">HubSpot, Apollo, Gong</)
  assert.equal(renderToStaticMarkup(createElement(PostingDetails, { lead: { ...lead, source_url: news } })), '')
  // A later read of the same page that proves less replaces what the first one kept: the card never mixes two reads.
  streamDiscoveryLeadProgress(db, job, researched(await checkOne({ stated_gap: null, named_tools: ['Gong'] })))
  assert.deepEqual(savedRows(db, id).posting, [['named_tool', 'Gong', 'tool named in the job posting', url]])
  db.close()
})

test('#1589 a lead saved at the end of the search keeps the proved details too', async () => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: ISSUE_SEARCH, seller: SELLER })
  const job = claimKeyedJob(db, id)
  const found: DiscoverResult = { leads: parsed(), seen: [postingPage],
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 }, stop: 'end_turn', model: 'claude-opus-5-5', note: null }
  let asked = 0
  const judgeYes: typeof fetch = async input => String(input) === 'https://api.anthropic.com/v1/messages'
    ? Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
    : new Response(null, { status: 403 })
  assert.equal(await runJob(db, job!, { master, fetchImpl: judgeYes, discover: true, enrichImpl: null, discoverImpl: async () => ++asked === 1 ? found : { ...found, leads: [], seen: [] } }), 'done')
  const { lead, posting } = savedRows(db, id)
  assert.deepEqual(posting, SAVED)
  assert.deepEqual(discoverPosting(lead), { gap: GAP, tools: ['HubSpot', 'Apollo', 'Gong'] })
  db.close()
})
