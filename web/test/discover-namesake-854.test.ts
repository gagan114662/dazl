import assert from 'node:assert/strict'
import test from 'node:test'
import { isShown } from '../lib/discover/check.ts'
import { runDiscovery } from '../lib/discover/run.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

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

function reply(model: string, value: unknown, pages: { url: string; text: string }[]) {
  return sseResponse(sseEvents({
    id: 'msg_854', model, stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      server_tool_use: { web_search_requests: 1, web_fetch_requests: pages.length } },
    content: [
      ...pages.map((page, i) => ({
        type: 'web_fetch_tool_result', tool_use_id: `srvtoolu_854_${i}`,
        content: { type: 'web_fetch_result', url: page.url,
          content: { type: 'document', title: company, source: { type: 'text', media_type: 'text/plain', data: page.text } } },
      })),
      { type: 'text', text: JSON.stringify(value) },
    ],
  }))
}

for (const spread of ['one answer', 'two passes', 'after a name-only hit'] as const) test(`#854 the built-in finder keeps both namesakes and their own proof: ${spread}`, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2025-04-03T12:00:00Z') })
  const replies = spread === 'one answer' ? [[branch, repeatedBranch, merger], []]
    : [[spread === 'two passes' ? branch : { ...branch, domain: null }], [repeatedBranch, merger]]
  let turns = 0
  let followup = ''
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname, 'https://api.anthropic.com/v1/messages')
    const request = JSON.parse(String(init?.body))
    const prompt = String(request.messages[0].content)
    if (request.model === 'claude-haiku-5-5') {
      return prompt.includes(branch.url)
        ? reply(request.model, { person: 'Taylor Example', title: 'President and CEO', person_source_url: branch.url }, [branchPage])
        : reply(request.model, {}, [mergerPage])
    }
    const sources = replies[turns++]
    assert.ok(sources, 'unexpected extra search pass')
    if (turns === 2) followup = prompt
    const pages = [branchPage, mergerPage].filter(page => sources.some(source => source.url === page.url))
    return reply(request.model, { leads: sources.map(source => ({
      company, domain: source.domain, signal: source.signal, signal_date: source.date,
      evidence_url: source.url, evidence_quote: source.quote,
    })) }, pages)
  }
  const run = await runDiscovery({ query: 'Find credit unions named Example First Credit Union that are expanding' },
    { maxUsd: 1, wantShown: 2 }, { apiKey: 'fixture', providerFetch, judge: null })
  const actual = run.leads.map(lead => [lead.domain, lead.evidence_url, lead.date, isShown(lead), lead.person, lead.person_source_url])
  t.diagnostic(JSON.stringify({ passes: run.passes, leads: actual }))
  assert.deepEqual(actual, [
    [branch.domain, branch.url, '2025-02-18', true, 'Taylor Example', branch.url],
    [merger.domain, merger.url, '2025-03-25', true, null, null],
  ])
  assert.equal(run.passes, spread === 'one answer' ? 1 : 2)
  if (spread === 'one answer') assert.equal(run.parse_counts?.duplicate, 1)
  if (spread === 'two passes') assert.match(followup, /Example First Credit Union[^\n]*example-first-east\.example/)
})
