import assert from 'node:assert/strict'
import test from 'node:test'
import { isShown } from '../lib/discover/check.ts'
import { runDiscovery } from '../lib/discover/run.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const company = 'Community First Credit Union'
const beachwalk = {
  domain: 'communityfirstfl.org',
  url: 'https://www.communityfirstfl.org/connect/community/media-releases/community-first-credit-union-opens-new-beachwalk-branch',
  date: '2025-02-12',
  signal: 'Opened its newest expansion branch',
  quote: 'Community First Credit Union announces it has officially opened its newest expansion branch at 525 Beachwalk Shore Drive in St. Johns County.',
  contactLine: '“St. Johns County has been growing rapidly, and we’ve been strategically building our network to serve even more members with neighborhood branches,” said Sam Inman, president and CEO of Community First Credit Union.',
}
const vocality = {
  domain: 'comfirstcu.org',
  url: 'https://www.comfirstcu.org/blog/vocality-community-cu-has-merged-into-community-first-cu',
  date: '2025-04-01',
  signal: 'Merged with Vocality Community Credit Union',
  quote: 'Vocality Community Credit Union (VCCU) has now legally merged into Community First Credit Union (CFCU)!',
}
const beachwalkPage = { url: beachwalk.url, text: `February 12, 2025 – ${beachwalk.quote} ${beachwalk.contactLine}` }
const vocalityPage = { url: vocality.url, text: `As of April 1, 2025, it’s official — ${vocality.quote}` }
const repeatedBeachwalk = { ...beachwalk, domain: 'www.communityfirstfl.org' }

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
  const replies = spread === 'one answer' ? [[beachwalk, repeatedBeachwalk, vocality], []]
    : [[spread === 'two passes' ? beachwalk : { ...beachwalk, domain: null }], [repeatedBeachwalk, vocality]]
  let turns = 0
  let followup = ''
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.origin + url.pathname, 'https://api.anthropic.com/v1/messages')
    const request = JSON.parse(String(init?.body))
    const prompt = String(request.messages[0].content)
    if (request.model === 'claude-haiku-5-5') {
      return prompt.includes(beachwalk.url)
        ? reply(request.model, { person: 'Sam Inman', title: 'President and CEO', person_source_url: beachwalk.url }, [beachwalkPage])
        : reply(request.model, {}, [vocalityPage])
    }
    const sources = replies[turns++]
    assert.ok(sources, 'unexpected extra search pass')
    if (turns === 2) followup = prompt
    const pages = [beachwalkPage, vocalityPage].filter(page => sources.some(source => source.url === page.url))
    return reply(request.model, { leads: sources.map(source => ({
      company, domain: source.domain, signal: source.signal, signal_date: source.date,
      evidence_url: source.url, evidence_quote: source.quote,
    })) }, pages)
  }
  const run = await runDiscovery({ query: 'Find credit unions named Community First Credit Union that are expanding' },
    { maxUsd: 1, wantShown: 2 }, { apiKey: 'fixture', providerFetch, judge: null })
  const actual = run.leads.map(lead => [lead.domain, lead.evidence_url, lead.date, isShown(lead), lead.person, lead.person_source_url])
  t.diagnostic(JSON.stringify({ passes: run.passes, leads: actual }))
  assert.deepEqual(actual, [
    [beachwalk.domain, beachwalk.url, '2025-02-12', true, 'Sam Inman', beachwalk.url],
    [vocality.domain, vocality.url, '2025-04-01', true, null, null],
  ])
  assert.equal(run.passes, spread === 'one answer' ? 1 : 2)
  if (spread === 'one answer') assert.equal(run.parse_counts?.duplicate, 1)
  if (spread === 'two passes') assert.match(followup, /Community First Credit Union[^\n]*communityfirstfl\.org/)
})
