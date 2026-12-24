import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { parseLeads } from '../lib/discover/agent.ts'
import { checkLead, isShown } from '../lib/discover/check.ts'
import { runDiscovery } from '../lib/discover/run.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { createQueryJob, listLeads } from '../lib/scan/store.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// The two press-release shapes are preserved, with names, domains, locations and dates anonymized.
const company = 'Example First Credit Union'
const branch = {
  domain: 'example-first-east.example',
  url: 'https://www.example-first-east.example/news/branch-opening',
  date: '2025-02-18',
  signal: 'Opened its newest expansion branch',
  quote: 'Example First Credit Union announces it has officially opened its newest expansion branch in the county.',
  contactLine: '“The county has been growing rapidly, and we’ve been strategically building our network to serve even more members with neighborhood branches,” said Taylor Example, president and CEO of Example First Credit Union.',
}
const merger = {
  domain: 'example-first-west.example',
  url: 'https://www.example-first-west.example/news/merger',
  date: '2025-03-25',
  signal: 'Merged with Example Neighborhood Credit Union',
  quote: 'Example Neighborhood Credit Union (ENCU) has now legally merged into Example First Credit Union (EFCU)!',
}
const branchPage = { url: branch.url, text: `February 18, 2025 – ${branch.quote} ${branch.contactLine}` }
const mergerPage = { url: merger.url, text: `As of March 25, 2025, it’s official — ${merger.quote}` }
const repeatedBranch = { ...branch, domain: 'www.example-first-east.example' }
const branchSubdomain = { ...branch, domain: 'research.example-first-east.example' }
const unconfirmed = { ...branch, url: 'https://www.example-first-east.example/news/branch-notice' }
const unconfirmedPage = { url: unconfirmed.url, text: `${company} shares its holiday hours.` }
const followupBranch = { ...branch, url: 'https://www.example-first-east.example/news/branch-opening-follow-up' }
const followupPage = { url: followupBranch.url, text: `February 18, 2025 – ${branch.quote} ${branch.contactLine}` }
const indexedFollowup = { ...followupPage, text: `${branch.quote} ${branch.contactLine}`, pageAge: '3 days ago' }
const query = 'Find credit unions named Example First Credit Union that are expanding'
const publishedContact = { person: 'Taylor Example', title: 'President and CEO', person_source_url: branch.url }

function reply(model: string, value: unknown, pages: { url: string; text: string; pageAge?: string }[]) {
  return sseResponse(sseEvents({
    id: 'msg_854', model, stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      server_tool_use: { web_search_requests: 1, web_fetch_requests: pages.length } },
    content: [
      ...pages.flatMap(page => page.pageAge ? [{
        type: 'web_search_tool_result', tool_use_id: 'srvtoolu_854_index',
        content: [{ type: 'web_search_result', url: page.url, title: company, page_age: page.pageAge }],
      }] : []),
      ...pages.map((page, i) => ({
        type: 'web_fetch_tool_result', tool_use_id: `srvtoolu_854_${i}`,
        content: { type: 'web_fetch_result', url: page.url,
          content: { type: 'document', title: company, source: { type: 'text', media_type: 'text/plain', data: page.text } } },
      })),
      { type: 'text', text: JSON.stringify(value) },
    ],
  }))
}

const unboundBranch = { ...branch, domain: null }
const replays = {
  'one answer with a subdomain repeat': [[branch, branchSubdomain, merger]],
  'capped first answer': [[unboundBranch, branch, merger]],
  'two passes': [[branch], [repeatedBranch, merger]],
  'after a name-only hit': [[unboundBranch], [repeatedBranch, merger]],
  'separate proof without a website': [[unboundBranch, merger], []],
  'website resolved by enrichment': [[unboundBranch, unconfirmed]],
  'enrichment finds a contact on the other confirmed row': [[unboundBranch, followupBranch]],
  'enrichment does not replace a printed date with an index date': [[unboundBranch, followupBranch]],
}
for (const [spread, replies] of Object.entries(replays)) test(`#854 the built-in finder preserves proof by account: ${spread}`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-04-03T12:00:00Z') })
  const keepFollowup = spread === 'enrichment finds a contact on the other confirmed row'
  const keepPrintedDate = spread === 'enrichment does not replace a printed date with an index date'
  const useFollowupContact = keepFollowup || keepPrintedDate
  const followupProof = keepPrintedDate ? indexedFollowup : followupPage
  const resolvedByEnrichment = useFollowupContact || spread === 'website resolved by enrichment'
  const carriesFirstContact = spread === 'after a name-only hit'
  let turns = 0
  let followup = ''
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname, 'https://api.anthropic.com/v1/messages')
    const request = JSON.parse(String(init?.body))
    const prompt = String(request.messages[0].content)
    if (request.model === 'claude-haiku-5-5') {
      if (prompt.includes(followupBranch.url)) return reply(request.model, { ...publishedContact, person_source_url: followupBranch.url }, [followupProof])
      if (!prompt.includes(branch.url)) return reply(request.model, {}, [])
      const contact = useFollowupContact ? {} : publishedContact
      return reply(request.model, { ...contact, domain: resolvedByEnrichment ? branch.domain : null }, [branchPage])
    }
    const sources = replies[turns++]
    assert.ok(sources, 'unexpected extra search pass')
    if (turns === 2) followup = prompt
    const pages = [branchPage, mergerPage, unconfirmedPage, followupProof].filter(page => sources.some(source => source.url === page.url))
    return reply(request.model, { leads: sources.map(source => ({
      company, domain: source.domain, signal: source.signal, signal_date: source.date,
      evidence_url: source.url, evidence_quote: source.quote,
      ...(carriesFirstContact && turns === 1 ? publishedContact : {}),
    })) }, pages)
  }
  const run = await runDiscovery({ query, ...(spread === 'capped first answer' ? { maxLeads: 2 } : {}) },
    { maxUsd: 1, wantShown: resolvedByEnrichment ? 1 : 2 }, { apiKey: 'fixture', providerFetch, judge: null, ...(carriesFirstContact ? { enrich: null } : {}) })
  const actual = run.leads.map(lead => [lead.domain, lead.evidence_url, lead.date, isShown(lead), lead.person, lead.person_source_url])
  t.diagnostic(JSON.stringify({ passes: run.passes, leads: actual }))
  const proof = keepFollowup ? followupBranch.url : branch.url
  const expected = spread === 'separate proof without a website' ? [] : [[branch.domain, proof, '2025-02-18', true,
    keepPrintedDate ? null : 'Taylor Example', keepPrintedDate ? null : proof]]
  if (!resolvedByEnrichment) expected.push([merger.domain, merger.url, '2025-03-25', true, null, null])
  assert.deepEqual(actual, expected)
  assert.equal(run.passes, replies.length)
  assert.equal(turns, replies.length)
  if (keepPrintedDate) assert.deepEqual(run.leads.map(lead => [lead.date_on_page, lead.date_source]), [[true, 'page']])
  if (spread === 'one answer with a subdomain repeat' || spread === 'capped first answer') assert.equal(run.parse_counts?.duplicate, 1)
  if (spread === 'two passes') assert.match(followup, /Example First Credit Union[^\n]*example-first-east\.example/)
})


test('#854 same-name rows with unknown websites stay separate until their own proof resolves them', () => {
  const parsed = parseLeads(JSON.stringify({ leads: [
    { company, domain: null, signal: branch.signal, signal_date: branch.date, evidence_url: branch.url, evidence_quote: branch.quote },
    { company, domain: null, signal: merger.signal, signal_date: merger.date, evidence_url: merger.url, evidence_quote: merger.quote },
  ] }), 2)
  assert.deepEqual(parsed.leads.map(row => [row.domain, row.evidence_url]), [[null, branch.url], [null, merger.url]])
  assert.equal(parsed.parse_counts?.duplicate, 0)
})

test('#854 an exact proof repeat with unknown websites still fills the contact instead of taking another slot', () => {
  const hit = { company, domain: null, signal: branch.signal, signal_date: branch.date, evidence_url: branch.url, evidence_quote: branch.quote }
  const parsed = parseLeads(JSON.stringify({ leads: [hit, { ...hit, ...publishedContact }] }), 2)
  assert.deepEqual(parsed.leads.map(row => [row.domain, row.evidence_url, row.person]), [[null, branch.url, 'Taylor Example']])
  assert.equal(parsed.parse_counts?.duplicate, 1)
})

test('#854 an exact proof repeat fills the website without clearing the previously cited contact', () => {
  const hit = { company, signal: branch.signal, signal_date: branch.date, evidence_url: branch.url, evidence_quote: branch.quote }
  const parsed = parseLeads(JSON.stringify({ leads: [
    { ...hit, ...publishedContact, domain: null },
    { ...hit, domain: branch.domain },
  ] }), 2)
  assert.deepEqual(parsed.leads.map(row => [row.domain, row.evidence_url, row.person, row.title, row.person_source_url]), [
    [branch.domain, branch.url, 'Taylor Example', 'President and CEO', branch.url],
  ])
})

test('#854 an exact proof repeat retains the alternate when the primary page cannot be opened', async () => {
  const hit = { company, signal: branch.signal, signal_date: branch.date, evidence_url: branch.url, evidence_quote: branch.quote }
  const parsed = parseLeads(JSON.stringify({ leads: [
    { ...hit, domain: null },
    { ...hit, domain: branch.domain, alternate_evidence: { url: followupBranch.url, quote: followupBranch.quote, date: followupBranch.date } },
  ] }), 2)
  assert.equal(parsed.leads.length, 1)
  const checked = await checkLead(parsed.leads[0], [{ ...followupPage, title: company, page_age: null }],
    async url => { assert.equal(String(url), branch.url); return new Response(null, { status: 403 }) }, 1000, new Date('2025-04-03T12:00:00Z'))
  assert.deepEqual([checked.evidence_url, checked.date, checked.date_on_page, isShown(checked)], [followupBranch.url, '2025-02-18', true, true])
})

function savedRun(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-04-03T12:00:00Z') })
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const master = randomBytes(32)
  saveKey(db, 'fixture', 'anthropic', 'synthetic-fixture', master)
  const start = (watchId?: string) => {
    const id = createQueryJob(db, 'fixture', { query, watchId, runBudget: JSON.stringify({ max_usd: 0.75 }) })
    const job = claimKeyedJob(db, id)
    assert.ok(job)
    return job
  }
  const run = (job: ReturnType<typeof start>, messages: (model: string, prompt: string) => Response, enrich = false) => runJob(db, job, {
    master, discover: true, ...(enrich ? {} : { enrichImpl: null }),
    fetchImpl: async (input, init) => {
      if (!init?.body) return new Response(null, { status: 404 })
      assert.equal(String(input), 'https://api.anthropic.com/v1/messages')
      const request = JSON.parse(String(init.body))
      if (!request.stream) return Response.json({ model: request.model, content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 10, output_tokens: 1 } })
      return messages(request.model, String(request.messages[0].content))
    },
  })
  return { db, start, run }
}

for (const stage of ['second search', 'people pass', 'one lookup left'] as const) test(`#854 saves same-name results with their own websites: ${stage}`, async t => {
  const { db, start, run } = savedRun(t)
  const enrich = stage !== 'second search'
  const cap = stage === 'one lookup left'
  for (const [name, value] of Object.entries({ DAZL_DISCOVER_WANT_SHOWN: '2', DAZL_DISCOVER_ENRICH_LEADS: cap ? '1' : '2' })) {
    const before = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (before === undefined) delete process.env[name]
      else process.env[name] = before
    })
  }
  const job = start()
  const answers = enrich ? [[unboundBranch, merger], []] : [[{ ...followupBranch, domain: null }, merger], [branch]]
  const lookups: string[] = []
  let turns = 0
  assert.equal(await run(job, (model, prompt) => {
    if (model === 'claude-haiku-5-5') {
      const page = [branchPage, mergerPage].find(page => prompt.includes(page.url))
      assert.ok(page)
      lookups.push(page.url)
      return reply(model, page === branchPage ? { ...publishedContact, domain: branch.domain } : {}, [page])
    }
    const sources = answers[turns++]
    assert.ok(sources, 'unexpected extra search pass')
    return reply(model, { leads: sources.map(source => ({
      company, domain: source.domain, signal: source.signal, signal_date: source.date,
      evidence_url: source.url, evidence_quote: source.quote,
      ...(source === branch ? publishedContact : {}),
    })) }, [followupPage, mergerPage, branchPage].filter(page => sources.some(source => source.url === page.url)))
  }, enrich), 'done')
  const saved = listLeads(db, 'fixture', job.id) as { id: string; company_domain: string | null; source_url: string;
    event_date: string | null; event_date_proof: string | null; name: string }[]
  saved.sort((a, b) => String(a.company_domain).localeCompare(String(b.company_domain)))
  const contacts = enrichmentsForLeads(db, 'fixture', saved.map(row => row.id))
  const actual = saved.map(row => [row.company_domain, row.source_url, row.event_date, row.event_date_proof, row.name,
    (contacts[row.id] ?? []).filter(entry => entry.kind === 'person').map(entry => entry.source_url)])
  t.diagnostic(JSON.stringify({ turns, lookups, saved: actual }))
  const east = [branch.domain, branch.url, branch.date, 'page_bound', 'Taylor Example', [branch.url]]
  const west = [merger.domain, merger.url, merger.date, 'page_bound', '', []]
  assert.deepEqual(actual, cap ? [west] : [east, west])
  assert.deepEqual(lookups.sort(), !enrich ? [] : cap ? [merger.url] : [branch.url, merger.url])
  assert.equal(turns, 2, 'the ambiguous hit does not fill the shown target')
})

test('#854 a watch keeps its whole-name exclusion when the history also has a known website', async t => {
  const { db, start, run } = savedRun(t)
  const watchId = 'example-watch'
  const prior = start(watchId)
  const insert = db.prepare('INSERT INTO leads (id, scan_job_id, company, company_domain, signal, source_url) VALUES (?, ?, ?, ?, ?, ?)')
  insert.run('earlier', prior.id, company, null, branch.signal, branch.url)
  insert.run('later', prior.id, company, branchSubdomain.domain, branch.signal, followupBranch.url)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(prior.id)
  const prompts: string[] = []
  assert.equal(await run(start(watchId), (model, prompt) => {
    prompts.push(prompt)
    return reply(model, { leads: [] }, [])
  }), 'done')
  const exclusions = prompts.map(prompt => prompt.match(/^Already found[^:\n]*: (.*?)(?:\. |\.$)/m)?.[1].split('; '))
  t.diagnostic(JSON.stringify({ watchExclusions: exclusions }))
  assert.deepEqual(exclusions, [
    [company, `${company} (${branch.domain})`],
    [company, `${company} (${branch.domain})`],
  ])
})
