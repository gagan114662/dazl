// The proof check reads pages the model proposed. Their addresses come from search results and the pages the model read, so a page that
// tells the model to cite an internal address must not get dazl's server to read it. Every read of such a page goes through the guarded
// public-page transport (lib/net/public-fetch.ts): the host must resolve to public addresses only, the connection uses the checked
// address, and every redirect hop is checked again. Wording from a recorded public funding post (fixtures/lead-dates-2250, names
// replaced).
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Resolver } from 'node:dns/promises'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'

type Rec = { url: string; title: string; company: string; blocks: string[]; text: string }
const blog = JSON.parse(readFileSync(new URL('./fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as Rec
const html = (r: Rec): string => r.blocks.map(b => `<script type="application/ld+json">${b}</script>`).join('\n') + `\n<p>${r.text}</p>`
const quote = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital, with continued support from Keystone Ventures and Northgate Labs, and a new partnership with Meridian Properties."
const now = new Date('2026-12-20T12:00:00Z')
const lead = (evidence_url: string): DiscoveredLead => ({
  company: blog.company, domain: 'fieldcrew.example', signal: quote, signal_date: null, evidence_url, evidence_quote: quote, person: null,
  title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'recorded page',
})
// The reader's copy of the post without its printed day, so only the page's own markup can date it.
const readerCopy: SeenPage = { url: blog.url, title: blog.title, page_age: null, text: blog.text.replace('Mar 25, 2026 ', '') }

// Name server answers by host; a host with no answer does not resolve.
function dns(t: TestContext, answers: Record<string, string[]>): string[] {
  const asked: string[] = []
  const answer = (v6: boolean) => async (host: string) => {
    asked.push(host)
    const found = (answers[host] ?? []).filter(a => a.includes(':') === v6)
    if (!found.length) throw Object.assign(new Error(`no ${v6 ? 'AAAA' : 'A'} record for ${host}`), { code: 'ENODATA' })
    return found
  }
  t.mock.method(Resolver.prototype, 'resolve4', answer(false))
  t.mock.method(Resolver.prototype, 'resolve6', answer(true))
  return asked
}

// Servers by address. Like a real fetch, a redirect is followed unless the caller asks for it by hand ('manual') or refuses it ('error').
type Route = { location?: string; body?: string }
function network(routes: Record<string, Route>): { send: typeof fetch; requested: string[] } {
  const requested: string[] = []
  const send: typeof fetch = async (input, init) => {
    let url = input instanceof Request ? input.url : String(input)
    for (let hop = 0; hop < 20; hop++) {
      requested.push(url)
      const route = routes[url]
      if (!route) return new Response(null, { status: 404 })
      if (route.location !== undefined) {
        const mode = init?.redirect ?? 'follow'
        if (mode === 'manual') return new Response(null, { status: 301, headers: { location: route.location } })
        if (mode === 'error') throw new TypeError('fetch failed: redirect')
        url = new URL(route.location, url).href
        continue
      }
      const res = new Response(route.body ?? '', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
      Object.defineProperty(res, 'url', { value: url })
      return res
    }
    throw new TypeError('fetch failed: too many redirects')
  }
  return { send, requested }
}

const PRIVATE = [['10.0.0.12'], ['127.0.0.1'], ['169.254.169.254'], ['192.168.1.20'], ['100.64.0.7'], ['::1'], ['fd00::5'], ['93.184.216.34', '10.0.0.12']]

test('a proof page on a host that resolves to a private address is never requested and proves nothing', async t => {
  for (const addresses of PRIVATE) {
    t.mock.restoreAll()
    dns(t, { 'www.fieldcrew.example': addresses })
    const net = network({ [blog.url]: { body: html(blog) } })
    const checked = await checkLead(lead(blog.url), [], net.send, 5_000, now)
    assert.deepEqual(net.requested, [], `no request to a host answering ${addresses.join(', ')}`)
    assert.notEqual(checked.proof, 'confirmed', addresses.join(', '))
    assert.equal(checked.proof_read_by, null, addresses.join(', '))
    assert.equal(checked.date, null, addresses.join(', '))
  }
})

test('a public proof page that redirects to a private address never reaches it', async t => {
  const internal = 'http://cms.fieldcrew.example/blog/series-a'
  const asked = dns(t, { 'fieldcrew.example': ['93.184.216.34'], 'cms.fieldcrew.example': ['169.254.169.254'] })
  const net = network({ 'https://fieldcrew.example/series-a': { location: internal }, [internal]: { body: html(blog) } })
  const checked = await checkLead(lead('https://fieldcrew.example/series-a'), [], net.send, 5_000, now)
  assert.deepEqual(net.requested, ['https://fieldcrew.example/series-a'], 'the redirect target is checked before it is requested')
  assert.ok(asked.includes('cms.fieldcrew.example'), 'the redirect target\'s address was looked up')
  assert.notEqual(checked.proof, 'confirmed')
  assert.equal(checked.date, null)
})

test('the markup read that dates a lead the reader confirmed goes through the same guard', async t => {
  // The reader's text confirms the post; the day is only in the page's markup, which the check reads itself.
  const internal = 'http://cms.fieldcrew.example/blog/series-a'
  for (const [answers, routes, sent] of [
    [{ 'www.fieldcrew.example': ['10.0.0.12'] }, { [blog.url]: { body: html(blog) } }, []],
    [{ 'www.fieldcrew.example': ['93.184.216.34'], 'cms.fieldcrew.example': ['127.0.0.1'] }, { [blog.url]: { location: internal }, [internal]: { body: html(blog) } }, [blog.url]],
  ] as [Record<string, string[]>, Record<string, Route>, string[]][]) {
    t.mock.restoreAll()
    dns(t, answers)
    const net = network(routes)
    const checked = await checkLead(lead(blog.url), [readerCopy], net.send, 5_000, now)
    assert.equal(checked.proof, 'confirmed', 'the reader\'s own text still confirms the post')
    assert.equal(checked.proof_read_by, 'reader')
    // A read that found nothing may be asked again later in the same check; it never goes anywhere but the cited public address.
    assert.deepEqual([...new Set(net.requested)], sent)
    assert.equal(checked.date, null, 'a private page\'s markup dates nothing')
  }
})

test('a public proof page is still read, and a redirect between public hosts is followed after its target is checked', async t => {
  const asked = dns(t, { 'www.fieldcrew.example': ['93.184.216.34'], 'fieldcrew.example': ['93.184.216.35'] })
  const net = network({ 'https://fieldcrew.example/series-a': { location: blog.url }, [blog.url]: { body: html(blog) } })
  const direct = await checkLead(lead(blog.url), [], net.send, 5_000, now)
  assert.deepEqual([direct.proof, direct.proof_read_by, direct.quote_on_page], ['confirmed', 'dazl', true])
  assert.equal(direct.date, '2026-03-25')
  const marked = await checkLead(lead(blog.url), [readerCopy], net.send, 5_000, now)
  assert.deepEqual([marked.proof, marked.proof_read_by, marked.date], ['confirmed', 'reader', '2026-03-25'], 'the reader\'s confirmation is dated by the public page\'s markup')
  net.requested.length = 0
  asked.length = 0
  const moved = await checkLead(lead('https://fieldcrew.example/series-a'), [], net.send, 5_000, now)
  assert.deepEqual([moved.proof, moved.proof_read_by], ['confirmed', 'dazl'])
  assert.deepEqual(net.requested, ['https://fieldcrew.example/series-a', blog.url])
  assert.ok(asked.includes('fieldcrew.example') && asked.includes('www.fieldcrew.example'), 'both hops were looked up before they were requested')
})

test('without an injected transport the check never hands a proposed page to fetch', async t => {
  dns(t, { 'www.fieldcrew.example': ['10.0.0.12'] })
  const net = network({ [blog.url]: { body: html(blog) } })
  t.mock.method(globalThis, 'fetch', net.send)
  const checked = await checkLead(lead(blog.url), [])
  assert.deepEqual(net.requested, [])
  assert.notEqual(checked.proof, 'confirmed')
  const marked = await checkLead(lead(blog.url), [readerCopy])
  assert.deepEqual(net.requested, [])
  assert.equal(marked.date, null)
})
