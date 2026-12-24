// #2550: a search's listed companies have their team pages read as the search host sends them, a few companies to a question, and
// each company's checked people go back to the host as soon as their answer is in, so the search shows them while the rest are
// read (#2406, #2004: an address counts only when the page prints it). The pages are laid out as small companies' sites are, with
// invented companies and people.
import test from 'node:test'
import assert from 'node:assert/strict'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { LEASE_RENEW_MS, listedSite, readListTeams } from '../lib/search/list-team-read.ts'
import { MIN_STALE_RUNNING_S } from '../lib/scan/store.ts'
import { TEAM_READ_COMPANIES, type TeamCompany } from '../lib/search/team-read.ts'

process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'

const SURNAMES = ['Aalto', 'Brandt', 'Calder', 'Dunmore', 'Ekholm', 'Farrow', 'Gaskell', 'Holloway', 'Ivers', 'Jessop', 'Kember', 'Lindqvist']
const surname = (n: number) => SURNAMES[n % SURNAMES.length]!
// A team page that links each address from a label, as most small sites do: the address is printed only in the link.
const team = (n: number) => `<html><head><title>Team</title><script>var staff = ["Not A Person"]</script></head><body><h1>Our team</h1>
<div class="member"><h3>Ilse ${surname(n)}</h3><p>Managing director</p><p><a href="mailto:ilse.${surname(n).toLowerCase()}@harbour${n}.example">Send Ilse an email</a></p></div>
<div class="member"><h3>Owen ${surname(n + 6)}</h3><p>Office manager</p></div><footer><a href="mailto:office@harbour${n}.example">office@harbour${n}.example</a></footer></body></html>`
const site = (n: number) => ({ company_id: `c${n}`, name: `Harbour Works ${n}`, website: `https://www.harbour${n}.example/`, status: 'read',
  pages: [{ url: `https://www.harbour${n}.example/`, kind: 'home', html: '<html><body><p>Welcome</p><a href="/team/">Team</a></body></html>' },
    { url: `https://www.harbour${n}.example/team/`, kind: 'team', html: team(n) }] })
// What the model reads on such a page; the address it gives Owen is not printed anywhere.
const answer = (batch: TeamCompany[]) => batch.flatMap((c, i) => {
  const n = c.id.slice(1)
  const [ilse, owen] = [surname(Number(n)), surname(Number(n) + 6)]
  return [`person | ${i + 1} | Ilse ${ilse} | Managing director | ilse.${ilse.toLowerCase()}@harbour${n}.example`,
    `person | ${i + 1} | Owen ${owen} | Office manager | owen.${owen.toLowerCase()}@harbour${n}.example`, `inbox | ${i + 1} | office@harbour${n}.example`]
}).join('\n')

// The search host: it sends the companies' pages one line at a time and keeps what comes back. At holdAfter it waits for `until`
// (the first save by default) and says so through `held`. Its answer ends with an error once the reader's signal aborts, as fetch's does.
function host(count: number, { holdAfter = Infinity, cut = false, until }: { holdAfter?: number; cut?: boolean; until?: Promise<void> } = {}) {
  const saved: { company_id: string; website: string; people: { name: string; email: string | null }[]; emails: string[] }[] = []
  let released = () => {}, reached = () => {}
  const firstSave = new Promise<void>(resolve => { released = resolve }), held = new Promise<void>(resolve => { reached = resolve })
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input))
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-service-token-only')
    if (u.pathname.endsWith('/people')) {
      const rows = JSON.parse(String(init?.body)).rows
      saved.push(...rows)
      released()
      return Response.json({ kept: rows.length })
    }
    const body = new ReadableStream<Uint8Array>({
      async start(stream) {
        init?.signal?.addEventListener('abort', () => stream.error(init.signal!.reason))
        for (let n = 0; n < count; n++) {
          if (n === holdAfter) { reached(); await (until ?? firstSave) }
          if (init?.signal?.aborted) return
          stream.enqueue(new TextEncoder().encode(JSON.stringify(site(n)) + '\n'))
        }
        if (!cut) stream.enqueue(new TextEncoder().encode(JSON.stringify({ done: true, sites: count, statuses: { read: count } }) + '\n'))
        stream.close()
      },
    })
    return new Response(body, { headers: { 'content-type': 'application/x-ndjson' } })
  }
  return { fetch: fetch as typeof globalThis.fetch, saved, held }
}

test('a mail link\'s address is read as printed beside its label, and nothing a script holds is page text', () => {
  const page = listedSite(site(1))!.pages[1]!
  assert.match(page.text, /Send Ilse an email ilse\.brandt@harbour1\.example/)
  assert.doesNotMatch(page.text, /Not A Person/)
})

test('each answer\'s checked people go back to the search host before the host has sent the rest of the list', { timeout: 10_000 }, async () => {
  // The host holds the rest of its list until the first read is saved: a read that waited for the whole list would never end.
  const { fetch, saved } = host(TEAM_READ_COMPANIES + 2, { holdAfter: TEAM_READ_COMPANIES })
  const asked: number[] = []
  const done = await readListTeams('a'.repeat(24), async (_prompt, batch) => { asked.push(batch.length); return answer(batch) },
    { fetch, goOn: () => false, together: 1 })
  assert.deepEqual(asked, [TEAM_READ_COMPANIES, 2])
  assert.equal(done.stopped, null)
  assert.deepEqual({ sites: done.sites, read: done.read, with_person: done.with_person, with_email: done.with_email, not_saved: done.not_saved },
    { sites: TEAM_READ_COMPANIES + 2, read: TEAM_READ_COMPANIES + 2, with_person: TEAM_READ_COMPANIES + 2, with_email: TEAM_READ_COMPANIES + 2, not_saved: 0 })
  const first = saved.find(r => r.company_id === 'c1')!
  assert.equal(first.website, 'https://www.harbour1.example/')
  assert.deepEqual(first.people.map(p => [p.name, p.email]), [['Ilse Brandt', 'ilse.brandt@harbour1.example'], ['Owen Holloway', null]])
  assert.deepEqual(first.emails.sort(), ['ilse.brandt@harbour1.example', 'office@harbour1.example'])
})

test('the read stops at a refused budget and at the search\'s own stop, and says which', async () => {
  const refused = new SpendRefused('scan_spend_cap')
  let tried = 0
  const capped = await readListTeams('b'.repeat(24), async () => { tried++; throw refused }, { fetch: host(TEAM_READ_COMPANIES * 3).fetch, goOn: e => e !== refused, together: 1 })
  assert.equal(capped.stopped, 'spend_refused:scan_spend_cap')
  assert.equal(tried, 1)
  const stop = new AbortController()
  const stopped = await readListTeams('c'.repeat(24), async (_prompt, batch) => { stop.abort(); return answer(batch) }, { fetch: host(TEAM_READ_COMPANIES * 3).fetch, goOn: () => true, together: 1, signal: stop.signal })
  assert.equal(stopped.stopped, 'search_stopped')
  assert.ok(stopped.read <= TEAM_READ_COMPANIES)
})

test('a refusal ends the read only once the questions already out are answered, and their people are kept', { timeout: 10_000 }, async () => {
  const { fetch, saved } = host(TEAM_READ_COMPANIES * 4)
  let asked = 0, ended = false, secondOut = () => {}, answerSecond = () => {}
  const out = new Promise<void>(resolve => { secondOut = resolve }), gate = new Promise<void>(resolve => { answerSecond = resolve })
  const reading = readListTeams('d'.repeat(24), async (_prompt, batch) => {
    if (asked++ === 0) { await out; throw new SpendRefused('scan_spend_cap') }
    secondOut()
    await gate
    return answer(batch)
  }, { fetch, goOn: () => false, together: 2 }).then(done => { ended = true; return done })
  await out
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ended, false, 'the read waits for the question still out')
  answerSecond()
  const done = await reading
  assert.deepEqual([done.stopped, asked, done.read, saved.length], ['spend_refused:scan_spend_cap', 2, TEAM_READ_COMPANIES, TEAM_READ_COMPANIES])
})

// #2607: a search asks as many team read questions at once as the gateway has slots. Each answer here costs a tenth of what one
// question may cost at most, as answers do: a question that fits the share only once fewer are out waits for one to end, so the
// read takes in every company its share pays for, and one that cannot fit even alone ends it.
test('questions asked at once together stay within the read\'s share, counting what the ones still out may cost', { timeout: 10_000 }, async () => {
  let asked = 0, spent = 0, out = 0, highest = 0
  const share = { usd: 1, spent: () => spent, worst: () => 0.4 }
  const done = await readListTeams('e'.repeat(24), async (_prompt, batch) => {
    asked++; out++; highest = Math.max(highest, spent + out * 0.4)
    await new Promise(resolve => setTimeout(resolve, 50))
    out--; spent += 0.04
    return answer(batch)
  }, { fetch: host(TEAM_READ_COMPANIES * 6).fetch, goOn: () => false, together: 3, share })
  assert.deepEqual([asked, done.read, done.stopped], [6, TEAM_READ_COMPANIES * 6, null], 'every company the share pays for is read')
  assert.ok(highest <= share.usd, `the questions out could together cost ${highest}`)
  let tried = 0
  const alone = await readListTeams('e'.repeat(24), async (_prompt, batch) => { tried++; return answer(batch) },
    { fetch: host(TEAM_READ_COMPANIES).fetch, goOn: () => false, together: 3, share: { usd: 0.3, spent: () => 0, worst: () => 0.4 } })
  assert.deepEqual([tried, alone.stopped], [0, 'spend_refused:team_read_share'])
})

test('a host answer that ends before its last line keeps what came and says the list was not read whole', { timeout: 10_000 }, async () => {
  const { fetch, saved } = host(TEAM_READ_COMPANIES + 1, { cut: true })
  const done = await readListTeams('f'.repeat(24), async (_prompt, batch) => answer(batch), { fetch, goOn: () => false, together: 1 })
  assert.deepEqual([done.stopped, done.sites, saved.length], ['host_stream_cut', TEAM_READ_COMPANIES + 1, TEAM_READ_COMPANIES + 1])
})

// A company listed with its page on a shared site (a social or directory host) is not that site: the people printed there are not its people.
test("a listed website on a shared host is not asked about, and no one is saved for it", { timeout: 10_000 }, async () => {
  const shared = { ...site(2), company_id: "c2", website: "https://www.facebook.com/harbour-works-2" }
  const saved: string[] = [], asked: string[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).endsWith("/people")) {
      const rows = JSON.parse(String(init?.body)).rows as { company_id: string }[]
      saved.push(...rows.map(r => r.company_id))
      return Response.json({ kept: rows.length })
    }
    return new Response([shared, site(1), { done: true }].map(line => JSON.stringify(line) + "\n").join(""))
  }) as typeof globalThis.fetch
  const done = await readListTeams("9".repeat(24), async (_prompt, batch) => { asked.push(...batch.map(c => c.id)); return answer(batch) }, { fetch, goOn: () => false, together: 1 })
  assert.deepEqual([asked, saved, done.sites], [["c1"], ["c1"], 1])
})

// Searches that die mid-run (#2259): a search renews its lease at each question and each step of its research, and one whose lease
// runs out is taken for a dead one and ended. Once its research is done it waits for this read alone, and the host may send nothing
// for minutes (a site that asks for a minute between requests), with no question asked meanwhile.
test('while the host sends nothing, the read renews the search\'s lease, and a renewal that fails stops the read', { timeout: 10_000 }, async t => {
  assert.ok(LEASE_RENEW_MS * 2 <= MIN_STALE_RUNNING_S * 1000, 'renewed at least twice within the shortest lease')
  t.mock.timers.enable({ apis: ['setInterval'] })
  let release = () => {}
  const until = new Promise<void>(resolve => { release = resolve })
  const quiet = host(TEAM_READ_COMPANIES + 1, { holdAfter: 1, until })
  let renewals = 0
  const reading = readListTeams('1'.repeat(24), async (_prompt, batch) => answer(batch), { fetch: quiet.fetch, goOn: () => false, together: 1, renew: async () => { renewals++ } })
  await quiet.held
  for (let i = 1; i <= 3; i++) { t.mock.timers.tick(LEASE_RENEW_MS); assert.equal(renewals, i, `renewed ${i} times in ${i} intervals of no question`) }
  release()
  const done = await reading
  assert.deepEqual([done.stopped, quiet.saved.length], [null, TEAM_READ_COMPANIES + 1])
  t.mock.timers.tick(LEASE_RENEW_MS * 2)
  assert.equal(renewals, 3, 'a read that has ended renews nothing')

  const lost = host(TEAM_READ_COMPANIES + 1, { holdAfter: 1, until: new Promise(() => {}) })
  const ending = readListTeams('2'.repeat(24), async (_prompt, batch) => answer(batch), { fetch: lost.fetch, goOn: () => false, together: 1, renew: async () => { throw new Error('scan_stopped') } })
  await lost.held
  t.mock.timers.tick(LEASE_RENEW_MS)
  assert.deepEqual([(await ending).stopped, lost.saved.length], ['search_stopped', 0])
})
