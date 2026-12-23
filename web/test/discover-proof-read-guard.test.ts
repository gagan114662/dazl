// The proof check reads pages the model proposed. Their addresses come from search results and the pages the model read, so a page that
// tells the model to cite an internal address must not get dazl's server to read it. Every read of such a page goes through the guarded
// public-page transport (lib/net/public-fetch.ts): the host must resolve to public addresses only, every redirect hop is checked again,
// and the default transport connects to the address it checked. Wording from a recorded public funding post (fixtures/lead-dates-2250,
// names replaced).
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { Resolver } from 'node:dns/promises'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'

type Rec = { url: string; title: string; company: string; blocks: string[]; text: string }
const blog = JSON.parse(readFileSync(new URL('./fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as Rec
const undatedText = blog.text.replace('Mar 25, 2026 ', '')
const html = (r: Rec, text = r.text): string => r.blocks.map(b => `<script type="application/ld+json">${b}</script>`).join('\n') + `\n<p>${text}</p>`
const quote = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital, with continued support from Keystone Ventures and Northgate Labs, and a new partnership with Meridian Properties."
const now = new Date('2026-12-20T12:00:00Z')
const lead = (evidence_url: string, more: Partial<DiscoveredLead> = {}): DiscoveredLead => ({
  company: blog.company, domain: 'fieldcrew.example', signal: quote, signal_date: null, evidence_url, evidence_quote: quote, person: null,
  title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'recorded page', ...more,
})
// The reader's copy of the post without its printed day, so only the page's own markup can date it.
const readerCopy: SeenPage = { url: blog.url, title: blog.title, page_age: null, text: undatedText }
const internal = 'http://cms.fieldcrew.example/blog/series-a'
const moved = 'https://fieldcrew.example/series-a'

// One log of lookups and requests in the order they happened, so a test can tell a host was checked before it was asked.
type Log = string[]
// Name server answers by host; a host with no answer does not resolve.
function dns(t: TestContext, log: Log, answers: Record<string, string[]>): void {
  const answer = (v6: boolean) => async (host: string) => {
    if (!v6) log.push(`lookup ${host}`)
    const found = (answers[host] ?? []).filter(a => a.includes(':') === v6)
    if (!found.length) throw Object.assign(new Error(`no ${v6 ? 'AAAA' : 'A'} record for ${host}`), { code: 'ENODATA' })
    return found
  }
  t.mock.method(Resolver.prototype, 'resolve4', answer(false))
  t.mock.method(Resolver.prototype, 'resolve6', answer(true))
}

// Servers by URL. Like a real fetch, a redirect is followed unless the caller asks for it by hand ('manual') or refuses it ('error').
type Route = { location?: string; status?: number; body?: string }
function network(log: Log, routes: Record<string, Route>): typeof fetch {
  return async (input, init) => {
    let url = input instanceof Request ? input.url : String(input)
    for (let hop = 0; hop < 20; hop++) {
      log.push(`GET ${url}`)
      const route = routes[url]
      if (!route) return new Response(null, { status: 404 })
      if (route.location !== undefined) {
        const mode = init?.redirect ?? 'follow'
        if (mode === 'manual') return new Response(null, { status: 301, headers: { location: route.location } })
        if (mode === 'error') throw new TypeError('fetch failed: redirect')
        url = new URL(route.location, url).href
        continue
      }
      const res = new Response(route.body ?? '', { status: route.status ?? 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
      Object.defineProperty(res, 'url', { value: url })
      return res
    }
    throw new TypeError('fetch failed: too many redirects')
  }
}
const requests = (log: Log) => log.filter(line => line.startsWith('GET '))

const PRIVATE = [['10.0.0.12'], ['127.0.0.1'], ['169.254.169.254'], ['192.168.1.20'], ['100.64.0.7'], ['::1'], ['fd00::5'], ['93.184.216.34', '10.0.0.12']]

test('a proof page on a host that resolves to a private address is never requested and proves nothing', async t => {
  for (const addresses of PRIVATE) {
    t.mock.restoreAll()
    const log: Log = []
    dns(t, log, { 'www.fieldcrew.example': addresses })
    const checked = await checkLead(lead(blog.url), [], network(log, { [blog.url]: { body: html(blog) } }), 5_000, now)
    assert.deepEqual(log, ['lookup www.fieldcrew.example'], `looked up, never asked: ${addresses.join(', ')}`)
    assert.deepEqual([checked.proof, checked.proof_read_by, checked.quote_on_page, checked.date], ['unseen', null, false, null], addresses.join(', '))
  }
})

test('a public proof page that redirects to a private address never reaches it', async t => {
  const log: Log = []
  dns(t, log, { 'fieldcrew.example': ['93.184.216.34'], 'cms.fieldcrew.example': ['169.254.169.254'] })
  const checked = await checkLead(lead(moved), [], network(log, { [moved]: { location: internal }, [internal]: { body: html(blog) } }), 5_000, now)
  assert.deepEqual(log, ['lookup fieldcrew.example', `GET ${moved}`, 'lookup cms.fieldcrew.example'])
  assert.deepEqual([checked.proof, checked.proof_read_by, checked.date], ['unseen', null, null])
})

test('the markup read that dates a lead the reader confirmed goes through the same guard', async t => {
  // The reader's text confirms the post; the day is only in the page's markup, which the check reads itself.
  for (const [answers, routes, asked] of [
    [{ 'www.fieldcrew.example': ['10.0.0.12'] }, { [blog.url]: { body: html(blog) } }, []],
    [{ 'www.fieldcrew.example': ['93.184.216.34'], 'cms.fieldcrew.example': ['127.0.0.1'] }, { [blog.url]: { location: internal }, [internal]: { body: html(blog) } }, [`GET ${blog.url}`]],
  ] as [Record<string, string[]>, Record<string, Route>, string[]][]) {
    t.mock.restoreAll()
    const log: Log = []
    dns(t, log, answers)
    const checked = await checkLead(lead(blog.url), [readerCopy], network(log, routes), 5_000, now)
    assert.deepEqual([checked.proof, checked.proof_read_by, checked.quote_on_page], ['confirmed', 'reader', true], 'the reader\'s own text still confirms the post')
    // A read that found nothing may be asked again later in the same check; it never goes anywhere but the cited public address.
    assert.deepEqual([...new Set(requests(log))], asked)
    assert.equal(checked.date, null, 'a private page\'s markup dates nothing')
    assert.ok(log.includes('lookup www.fieldcrew.example'))
  }
})

test('a public proof page is still read, and a redirect between public hosts is followed after its target is checked', async t => {
  const log: Log = []
  dns(t, log, { 'www.fieldcrew.example': ['93.184.216.34'], 'fieldcrew.example': ['93.184.216.35'] })
  const send = network(log, { [moved]: { location: blog.url }, [blog.url]: { body: html(blog) } })
  const direct = await checkLead(lead(blog.url), [], send, 5_000, now)
  assert.deepEqual([direct.proof, direct.proof_read_by, direct.quote_on_page, direct.date], ['confirmed', 'dazl', true, '2026-03-25'])
  const marked = await checkLead(lead(blog.url), [readerCopy], send, 5_000, now)
  assert.deepEqual([marked.proof, marked.proof_read_by, marked.date], ['confirmed', 'reader', '2026-03-25'], 'the reader\'s confirmation is dated by the public page\'s markup')
  log.length = 0
  const followed = await checkLead(lead(moved), [], send, 5_000, now)
  assert.deepEqual([followed.proof, followed.proof_read_by], ['confirmed', 'dazl'])
  assert.deepEqual(log, ['lookup fieldcrew.example', `GET ${moved}`, 'lookup www.fieldcrew.example', `GET ${blog.url}`])
})

test('the guarded read keeps what the answer means: gone, refused, and moved to the home page', async t => {
  const log: Log = []
  dns(t, log, { 'www.fieldcrew.example': ['93.184.216.34'], 'news.fieldcrew.example': ['93.184.216.36'] })
  for (const status of [404, 410]) {
    const gone = await checkLead(lead(blog.url), [], network(log, { [blog.url]: { status } }), 5_000, now)
    assert.deepEqual([gone.proof, gone.proof_read_by], ['gone', 'dazl'], `${status}`)
  }
  // A site that refuses dazl's own read (403) leaves the lead to the alternate page the run's reader did read; any other failure does not.
  const elsewhere = 'https://news.fieldcrew.example/series-a'
  const withAlternate = lead(blog.url, { alternate_evidence: { url: elsewhere, quote, date: null } })
  const alternatePage: SeenPage = { url: elsewhere, title: blog.title, page_age: null, text: undatedText }
  const refused = await checkLead(withAlternate, [alternatePage], network(log, { [blog.url]: { status: 403 } }), 5_000, now)
  assert.deepEqual([refused.proof, refused.proof_read_by, refused.evidence_url], ['confirmed', 'reader', elsewhere])
  const failed = await checkLead(withAlternate, [alternatePage], network(log, { [blog.url]: { status: 500 } }), 5_000, now)
  assert.deepEqual([failed.proof, failed.evidence_url], ['unseen', blog.url])
  // A cited page that now redirects to its site's home page: the home page's markup dates nothing, read directly or after the reader.
  const home = 'https://www.fieldcrew.example/'
  const routes = { [blog.url]: { location: '/' }, [home]: { body: html(blog, undatedText) } }
  const direct = await checkLead(lead(blog.url), [], network(log, routes), 5_000, now)
  assert.deepEqual([direct.proof, direct.date], ['confirmed', null])
  const marked = await checkLead(lead(blog.url), [readerCopy], network(log, routes), 5_000, now)
  assert.deepEqual([marked.proof, marked.date], ['confirmed', null])
  const own = await checkLead(lead(blog.url), [], network(log, { [blog.url]: { body: html(blog, undatedText) } }), 5_000, now)
  assert.equal(own.date, '2026-03-25', 'the same markup at the post\'s own address dates it')
})

test('without an injected transport the check connects only to the address it checked, never through fetch', async t => {
  const log: Log = []
  t.mock.method(globalThis, 'fetch', network(log, { [blog.url]: { body: html(blog) } }))
  // The request is stopped before it leaves; its options show where it would have connected.
  const sent: { url: string; lookup: (host: string, o: { all: true }, cb: (e: Error | null, a: unknown) => void) => void }[] = []
  t.mock.method(https, 'request', (url: URL, options: { lookup: (typeof sent)[number]['lookup'] }) => {
    sent.push({ url: String(url), lookup: options.lookup })
    throw new Error('test: no connection')
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const answers = { 'www.fieldcrew.example': ['93.184.216.34'] }
  dns(t, log, answers)
  const checked = await checkLead(lead(blog.url), [])
  assert.equal(checked.proof, 'unseen')
  const marked = await checkLead(lead(blog.url), [readerCopy])
  assert.equal(marked.date, null)
  assert.deepEqual(requests(log), [], 'the global fetch was never asked')
  assert.ok(sent.length >= 2)
  for (const request of sent) {
    assert.equal(request.url, blog.url)
    const address = await new Promise(resolve => request.lookup('www.fieldcrew.example', { all: true }, (_, a) => resolve(a)))
    assert.deepEqual(address, [{ address: '93.184.216.34', family: 4 }])
  }
  sent.length = 0
  log.length = 0
  answers['www.fieldcrew.example'] = ['10.0.0.12']
  await checkLead(lead(blog.url), [readerCopy])
  assert.deepEqual([sent, requests(log)], [[], []], 'a private answer sends nothing at all')
})
