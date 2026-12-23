// #2550 step 3 (email quality): every published address in the lead base carries what free checks can say about it - whether it is a
// named person's, a desk's or nobody's in particular, whether it is on the company's own domain, the DNS mail-server reading of its domain
// with the time it was taken - and where and when it was read. Nothing here sends mail or opens a mail server, and no address is built.
// The local parts below are among the most common in the company base's own listed emails (Overture release 2026-12-16.0, counted on the
// search host on 2026-12-23); the domains are reserved example names. The DNS answers are real resolver readings taken that day
// (node:dns resolveMx): iana.org's mail servers, example.com's RFC 7505 null record, an unregistered name and www.example.com, which has
// an address but no mail record.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { annotateContacts, checkDomains, classifyAddress } from '../lib/people/email-quality.ts'
import { checkDomainMx, type MxLookup } from '../lib/people/email-check.ts'

const dnsError = (code: string) => Object.assign(new Error(`queryMx ${code} name`), { code })
const READINGS: Record<string, () => Promise<{ exchange: string; priority: number }[]>> = {
  'iana.org': async () => [{ exchange: 'pechora6.icann.org', priority: 10 }, { exchange: 'pechora7.icann.org', priority: 10 }, { exchange: 'pechora8.icann.org', priority: 10 }, { exchange: 'pechora1.icann.org', priority: 10 }],
  'example.com': async () => [{ exchange: '', priority: 0 }],
  'no-such-domain-2550-dazl.com': async () => { throw dnsError('ENOTFOUND') },
  'www.example.com': async () => { throw dnsError('ENODATA') },
}
const real: MxLookup = d => (READINGS[d] ?? (async () => { throw dnsError('ETIMEOUT') }))()
const AT = 1_798_041_600   // 2026-12-23T12:00:00Z, seconds
const LISTING = 'overture 2026-12-16.0'

test('#2550 a shared desk is a role address, by the same rules the lead card and the draft check use', () => {
  for (const local of ['info', 'contact', 'contato', 'sales', 'hello', 'office', 'kontakt', 'support', 'customerservice', 'enquiries', 'press'])
    assert.equal(classifyAddress({ email: `${local}@harbourhotel.example`, website: 'https://harbourhotel.example/', source: LISTING, seen_at: AT })?.kind, 'role', local)
})

test('#2550 an address is a person\'s only when it carries the name of the person its source names beside it', () => {
  const at = (email: string, person?: string) => classifyAddress({ email, website: 'https://northquay-supply.example', person, source: 'https://northquay-supply.example/team', seen_at: AT })?.kind
  assert.equal(at('dana.reyes@northquay-supply.example', 'Dana Reyes'), 'person')
  assert.equal(at('dreyes@northquay-supply.example', 'Dana Reyes'), 'person')
  assert.equal(at('dana.reyes@northquay-supply.example'), 'unnamed', 'nobody named beside it: it may be a person\'s, but whose is not known')
  assert.equal(at('mike@northquay-supply.example', 'Dana Reyes'), 'unnamed', 'another person\'s first name is not this person\'s address')
  assert.equal(at('info@northquay-supply.example', 'Dana Reyes'), 'role', 'a desk printed beside a name is still a desk')
  assert.equal(at('dana.reyes@northquay-supply.example', 'Practice Manager'), 'unnamed', 'a job title is not a person\'s name')
})

test('#2550 own domain: the address is on the company\'s website domain, or it is not', () => {
  const own = (email: string, website: string | null) => classifyAddress({ email, website, source: LISTING, seen_at: AT })?.own_domain
  assert.equal(own('info@harbourhotel.example', 'https://www.harbourhotel.example/rooms'), true)
  assert.equal(own('stay@mail.harbourhotel.example', 'http://harbourhotel.example'), true)
  assert.equal(own('info@harbourhotel.example', 'www.harbourhotel.example'), true, 'a listing may print its website without a scheme')
  assert.equal(own('bookings@harbourhotel.example', 'https://shop.harbourhotel.example/'), true, 'a page on a subdomain is the same company website')
  assert.equal(own('harbourhotel@freemail.example', 'https://harbourhotel.example'), false)
  assert.equal(own('info@harbourhotel.example', null), false, 'no website: nothing to be on')
  assert.equal(own('alpha@builder-alpha.wixsite.com', 'https://builder-beta.wixsite.com/'), false, 'two sites on one builder host are two companies')
})

test('#2550 a reading keeps the address as printed (trimmed, in lower case), its source and seen date; without a whole address or a source there is nothing to keep', () => {
  const got = classifyAddress({ email: '  Info@HarbourHotel.example ', website: 'https://harbourhotel.example', source: LISTING, seen_at: AT })
  assert.deepEqual(got, { email: 'info@harbourhotel.example', domain: 'harbourhotel.example', kind: 'role', own_domain: true, source: LISTING, seen_at: AT })
  for (const [email, source, seen] of [['info@', LISTING, AT], ['@harbourhotel.example', LISTING, AT], ['info harbourhotel.example', LISTING, AT], ['a@b@harbourhotel.example', LISTING, AT],
    ['info@harbourhotel.example', '', AT], ['info@harbourhotel.example', LISTING, 0]] as const)
    assert.equal(classifyAddress({ email, website: 'https://harbourhotel.example', source, seen_at: seen }), null, `${email} | ${source} | ${seen}`)
})

test('#2550 the mail-server reading of a domain, from real resolver answers: only a listed mail server is mx_found, and a lookup that did not finish records no verdict', async () => {
  const got: Record<string, [string | null, string]> = {}
  for (const domain of [...Object.keys(READINGS), 'slow-resolver.example']) { const r = await checkDomainMx(domain, real, AT); assert.equal(r.checked_at, AT); got[domain] = [r.verdict, r.reason] }
  assert.deepEqual(got, {
    'iana.org': ['mx_found', 'mx'], 'example.com': ['no_mx', 'null_mx'], 'no-such-domain-2550-dazl.com': ['no_mx', 'no_domain'], 'www.example.com': ['no_mx', 'no_mx'],
    'slow-resolver.example': [null, 'lookup_failed'],
  })
  let asked = 0
  for (const domain of ['localhost', '10.0.0.7', 'intranet.local', '']) assert.deepEqual(await checkDomainMx(domain, async () => { asked++; return [] }, AT), { verdict: 'no_mx', reason: 'not_mail_domain', checked_at: AT }, domain)
  assert.equal(asked, 0, 'a name that can never take mail is not looked up')
})

test('#2550 in bulk, each domain is looked up once and at most N at a time; an unfinished lookup is asked again next run, an old reading is retaken', async () => {
  const domains = Array.from({ length: 200 }, (_, i) => ['iana.org', 'example.com', 'www.example.com', 'slow-resolver.example'][i % 4])
  let inFlight = 0, most = 0
  const asked: string[] = []
  const counted: MxLookup = async d => { asked.push(d); inFlight++; most = Math.max(most, inFlight); await new Promise(r => setTimeout(r, 2)); inFlight--; return real(d) }
  const kept: string[] = []
  const first = await checkDomains(domains, { lookup: counted, concurrency: 2, now: () => AT, onReading: r => kept.push(r.domain) })
  assert.deepEqual(asked.sort(), ['example.com', 'iana.org', 'slow-resolver.example', 'www.example.com'])
  assert.ok(most <= 2, `at most 2 lookups at once, saw ${most}`)
  assert.equal(first.get('iana.org')?.verdict, 'mx_found')
  assert.equal(first.get('slow-resolver.example')?.verdict, null)
  assert.deepEqual(kept.sort(), ['example.com', 'iana.org', 'www.example.com'], 'only a finished reading is kept for the next run')

  asked.length = 0
  const known = new Map([...first].filter(([, r]) => r.verdict !== null))
  known.set('example.com', { ...known.get('example.com')!, checked_at: AT - 31 * 86_400 })
  const second = await checkDomains(domains, { lookup: counted, now: () => AT + 60, known, maxAgeDays: 30 })
  assert.deepEqual(asked.sort(), ['example.com', 'slow-resolver.example'])
  assert.equal(second.get('iana.org')?.checked_at, AT, 'a fresh reading is reused with its own date')
  assert.equal(second.get('example.com')?.checked_at, AT + 60)
})

test('#2550 a contacts file: each line gets its reading or is counted as refused, in order, and the counts carry no address', async () => {
  const lines = [
    JSON.stringify({ company_id: 'a', email: 'info@iana.org', website: 'https://www.iana.org/', source: LISTING, seen_at: AT }),
    'not json',
    JSON.stringify({ company_id: 'b', email: 'dana.reyes@example.com', website: 'https://example.com', person: 'Dana Reyes', source: 'https://example.com/team', seen_at: AT }),
    JSON.stringify({ company_id: 'c', email: 'info@iana.org', website: 'https://www.iana.org/' }),
    JSON.stringify({ company_id: 'd', email: 'mike@slow-resolver.example', website: null, source: LISTING, seen_at: AT }),
  ]
  const asked: string[] = []
  const out: unknown[] = []
  const counts = await annotateContacts((async function* () { yield* lines })(), line => { out.push(JSON.parse(line)) }, { lookup: d => { asked.push(d); return real(d) }, now: () => AT })
  assert.deepEqual(out, [
    { company_id: 'a', email: 'info@iana.org', website: 'https://www.iana.org/', source: LISTING, seen_at: AT, quality: { email: 'info@iana.org', domain: 'iana.org', kind: 'role', own_domain: true, source: LISTING, seen_at: AT, mx: { verdict: 'mx_found', reason: 'mx', checked_at: AT } } },
    { company_id: 'b', email: 'dana.reyes@example.com', website: 'https://example.com', person: 'Dana Reyes', source: 'https://example.com/team', seen_at: AT, quality: { email: 'dana.reyes@example.com', domain: 'example.com', kind: 'person', own_domain: true, source: 'https://example.com/team', seen_at: AT, mx: { verdict: 'no_mx', reason: 'null_mx', checked_at: AT } } },
    { company_id: 'd', email: 'mike@slow-resolver.example', website: null, source: LISTING, seen_at: AT, quality: { email: 'mike@slow-resolver.example', domain: 'slow-resolver.example', kind: 'unnamed', own_domain: false, source: LISTING, seen_at: AT, mx: { verdict: null, reason: 'lookup_failed', checked_at: AT } } },
  ])
  assert.deepEqual(asked.sort(), ['example.com', 'iana.org', 'slow-resolver.example'])
  assert.deepEqual(counts, { lines: 5, refused: 2, addresses: 3, domains: 3, looked_up: 3, kind: { person: 1, role: 1, unnamed: 1 }, own_domain: 2, mx: { mx_found: 1, no_mx: 1, unchecked: 1 } })
  assert.doesNotMatch(JSON.stringify(counts), /@/)
})
