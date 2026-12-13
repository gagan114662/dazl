// C1: one resolver for any place on earth (free OpenStreetMap Nominatim search), cached, paced at 1 request / second, fail-soft.
// Recorded answers only: the network fence refuses any real request.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { placePhrasesIn, beginningsOf, openingNamesIn } from '../lib/geo/place-phrases.ts'
import { resolvePlace, resolvePlaces, filePlaceStore, primeRequestPlaces, PLACE_RESOLVER_UA } from '../lib/geo/resolve-place.ts'
import { knownPlace, namesakes, isAmbiguous, countryOfName, sameNameRule } from '../lib/geo/place-registry.ts'
import { statedPlaceOf } from '../lib/geo/stated-place.ts'
import { fixtureFetch, fastDeps, resetGeo } from './helpers/geo-fixture.ts'

test.beforeEach(() => resetGeo())

test('a city nobody listed resolves to city, region, country, code, coordinates, box and display', async () => {
  const f = fixtureFetch()
  const r = await resolvePlace('Pune', fastDeps(f))
  assert.ok(r)
  assert.equal(r.place.city, 'Pune'); assert.equal(r.place.region, 'Maharashtra'); assert.equal(r.place.country, 'India'); assert.equal(r.place.country_code, 'IN')
  assert.equal(r.place.region_code, 'IN-MH'); assert.equal(r.place.kind, 'city')
  assert.ok(Math.abs(r.place.lat - 18.52) < 0.5 && Math.abs(r.place.lon - 73.85) < 0.5)
  assert.equal(r.place.bbox?.length, 4); assert.ok(r.place.bbox![0] < r.place.bbox![1] && r.place.bbox![2] < r.place.bbox![3])
  assert.match(r.place.display, /Pune.*India/)
  assert.equal(isAmbiguous(r), false)   // the district of the same city is not another place of that name
})
test('the request goes to the free search endpoint with an identifying User-Agent', async () => {
  const f = fixtureFetch()
  await resolvePlace('Oakville, Ontario', fastDeps(f))
  assert.equal(f.calls.length, 1)
  const u = new URL(f.calls[0].url)
  assert.equal(u.origin + u.pathname, 'https://nominatim.openstreetmap.org/search')
  assert.equal(u.searchParams.get('format'), 'jsonv2'); assert.equal(u.searchParams.get('addressdetails'), '1'); assert.equal(u.searchParams.get('extratags'), '1'); assert.equal(u.searchParams.get('q'), 'Oakville, Ontario')
  assert.equal(f.calls[0].userAgent, PLACE_RESOLVER_UA); assert.match(PLACE_RESOLVER_UA, /dazl.*https?:\/\//i)
})
test('a town written with its province, and a district of a city', async () => {
  const f = fixtureFetch()
  const o = await resolvePlace('Oakville, Ontario', fastDeps(f))
  assert.deepEqual([o?.place.city, o?.place.region, o?.place.country_code, o?.place.kind], ['Oakville', 'Ontario', 'CA', 'city'])
  const d = await resolvePlace('Dubai Marina', fastDeps(f))
  assert.deepEqual([d?.place.name, d?.place.country_code, d?.place.kind], ['Dubai Marina', 'AE', 'district'])
  assert.equal(d?.place.region_code, 'AE-DU')
})
test('an ambiguous name returns the best reading AND the same-named places elsewhere', async () => {
  const f = fixtureFetch()
  const r = await resolvePlace('London', fastDeps(f))
  assert.ok(r)
  assert.equal(r.place.country_code, 'GB'); assert.equal(r.place.region, 'England')
  const others = namesakes(r)
  assert.deepEqual(others.map(c => [c.region, c.country_code]), [['Ontario', 'CA']])   // the City of London is the same place, not a namesake
  const p = await resolvePlace('Paris', fastDeps(f))
  assert.deepEqual(namesakes(p!).map(c => [c.region, c.country_code]), [['Texas', 'US']])
})
test('a bare name is ambiguous only when a namesake is about as big as the best reading: the same two numbers for every name', async () => {
  const f = fixtureFetch()
  const amb = async (q: string) => isAmbiguous((await resolvePlace(q, fastDeps(f)))!)
  // one place plainly dominates the name: the bare name means it (the namesakes are still returned, for the shared-name rule)
  for (const q of ['London', 'Paris', 'Toronto', 'Pune', 'Sydney', 'Cairo', 'Lagos', 'Portland', 'Birmingham', 'Perth', 'Manchester', 'Austin', 'Vancouver']) assert.equal(await amb(q), false, q)
  // two places of about the same size: the name alone does not say which
  for (const q of ['Springfield', 'Cambridge', 'Richmond', 'Pasadena', 'Arlington', 'Valencia', 'Santiago', 'Newcastle']) assert.equal(await amb(q), true, q)
  // a county or a state that shares a city's name is another level, not a second city of that name
  assert.equal(await amb('Oakland'), false); assert.equal(await amb('Dubai'), false); assert.equal(await amb('New York City'), false)
  // the COUNTRY of a bare name: uncertain only when the rival is in another country
  const country = async (q: string) => countryOfName((await resolvePlace(q, fastDeps(f)))!)
  assert.equal(await country('Toronto'), 'CA'); assert.equal(await country('Springfield'), 'US'); assert.equal(await country('Lagos'), 'NG'); assert.equal(await country('Arlington'), 'US')
  assert.equal(await country('Cambridge'), null); assert.equal(await country('Valencia'), null); assert.equal(await country('Santiago'), null)
})
test('the words a request may name as places, and priming them before a scan reads anything', async () => {
  const names = (t: string) => placePhrasesIn(t).map(p => p.text)
  assert.deepEqual(names('Find agencies in New Delhi hiring SDRs, or near Pune.'), ['New Delhi', 'Pune'])
  assert.deepEqual(names('Find agencies in London, Leeds and Manchester. We sell software.'), ['London', 'Leeds', 'Manchester'])
  assert.deepEqual(names('clinics from St. Louis or Cape Town'), ['St. Louis', 'Cape Town'])
  assert.deepEqual(names('marketing agencies hiring account executives'), [])
  assert.deepEqual(names('companies in fintech with offices in the north'), [])   // lower case after the preposition: not a name
  assert.deepEqual(placePhrasesIn('startups in Paris, Texas'), [{ text: 'Paris', qualified: true, field: false }, { text: 'Texas', qualified: false, field: false }])
  assert.deepEqual(placePhrasesIn('Dubai Marina'), [{ text: 'Dubai Marina', qualified: false, field: true }])   // a place field: the whole text is the name
  assert.deepEqual(beginningsOf('New Delhi Hiring'), ['New Delhi Hiring', 'New Delhi', 'New'])
  const f = fixtureFetch()
  assert.equal(knownPlace('Pune'), null)
  await primeRequestPlaces('Find agencies in Pune hiring', ['Oakville, Ontario', '', 7, 'Oakville, Ontario'], fastDeps(f))
  assert.deepEqual(f.calls.map(c => new URL(c.url).searchParams.get('q')), ['Oakville, Ontario', 'Pune', 'Find'])   // the field as written, each name after a preposition, then the word the request opens with (asked once, remembered)
  assert.equal(knownPlace('Oakville')?.place.region_code, 'CA-ON')   // the place's own name reads the same answer
  // a run with a word too many falls back to its beginning, and stops there
  await primeRequestPlaces('agencies in Mumbai Zzunknownword', [], fastDeps(f))
  assert.deepEqual(f.calls.slice(3).map(c => new URL(c.url).searchParams.get('q')), ['Mumbai Zzunknownword', 'Mumbai'])   // 'agencies' opens the request in lower case: not a name
  assert.equal(knownPlace('pune')?.place.country_code, 'IN'); assert.equal(knownPlace('Oakville, Ontario')?.place.region_code, 'CA-ON')
  // a dead service never fails the caller
  resetGeo()
  await primeRequestPlaces('in Pune', ['Mumbai'], { fetchImpl: (async () => { throw new Error('down') }) as typeof fetch, sleep: async () => {}, store: null })
  assert.equal(knownPlace('Pune'), null)
})
test('the one shared-name rule: same name, different region is a mismatch unless the stated region / country agrees', async () => {
  const f = fixtureFetch()
  const london = (await resolvePlace('London', fastDeps(f)))!.place
  assert.equal(sameNameRule(london, statedPlaceOf('London, Ontario')!), 'different_region')
  assert.equal(sameNameRule(london, statedPlaceOf('London, ON')!), 'different_region')
  assert.equal(sameNameRule(london, statedPlaceOf('London, Canada')!), 'different_region')
  assert.equal(sameNameRule(london, statedPlaceOf('London, UK')!), 'same')
  assert.equal(sameNameRule(london, statedPlaceOf('London, England')!), 'same')
  assert.equal(sameNameRule(london, statedPlaceOf('London')!), 'unknown')            // no region stated: the caller decides
  assert.equal(sameNameRule(london, statedPlaceOf('Leeds, UK')!), 'different_name')
  // exactly the same rule for a pair nobody special-cased
  const paris = (await resolvePlace('Paris', fastDeps(f)))!.place
  assert.equal(sameNameRule(paris, statedPlaceOf('Paris, Texas')!), 'different_region')
  assert.equal(sameNameRule(paris, statedPlaceOf('Paris, TX')!), 'different_region')
  assert.equal(sameNameRule(paris, statedPlaceOf('Paris, France')!), 'same')
  const oak = (await resolvePlace('Oakville, Ontario', fastDeps(f)))!.place
  assert.equal(sameNameRule(oak, statedPlaceOf('Oakville, ON')!), 'same')
  assert.equal(sameNameRule(oak, statedPlaceOf('Oakville, Connecticut')!), 'different_region')
  assert.equal(sameNameRule(oak, statedPlaceOf('Oakville, CT')!), 'different_region')
  // an older name of the same city is the same city
  const mumbai = (await resolvePlace('Mumbai', fastDeps(f)))!.place
  assert.equal(sameNameRule(mumbai, statedPlaceOf('Bombay, India')!), 'same')
})
test('cached in process: the second ask sends nothing, in any letter case or spacing', async () => {
  const f = fixtureFetch()
  const a = await resolvePlace('Pune', fastDeps(f)); const b = await resolvePlace('  pune ', fastDeps(f))
  assert.equal(f.calls.length, 1); assert.deepEqual(b, a)
  assert.equal(knownPlace('PUNE')?.place.country_code, 'IN')   // and readable synchronously afterwards
})
test('two callers asking the same place at once share one request', async () => {
  const f = fixtureFetch()
  const [a, b] = await Promise.all([resolvePlace('Mumbai', fastDeps(f)), resolvePlace('Mumbai', fastDeps(f))])
  assert.equal(f.calls.length, 1); assert.deepEqual(a, b)
})
test('at most one request per second, however many places are asked at once', async () => {
  let clock = 1_000_000; const sleeps: number[] = []
  const f = fixtureFetch({}, () => clock)
  const deps = { fetchImpl: f.fetchImpl, now: () => clock, sleep: async (ms: number) => { await new Promise(r => setImmediate(r)); sleeps.push(ms); clock += ms }, store: null }   // the admitted request is sent before the next one's wait moves the clock
  await Promise.all(['Pune', 'Mumbai', 'Paris', 'London'].map(p => resolvePlace(p, deps)))
  assert.equal(f.calls.length, 4)
  for (let i = 1; i < f.calls.length; i++) assert.ok(f.calls[i].at - f.calls[i - 1].at >= 1_000, `request ${i} came ${f.calls[i].at - f.calls[i - 1].at} ms after the one before`)
  assert.equal(sleeps.length, 3)
})
test('fail-soft: an HTTP error, a thrown fetch, a non-list body and a timeout all answer null and are asked again later', async () => {
  const deps = (fetchImpl: typeof fetch) => ({ fetchImpl, sleep: async () => {}, store: null, timeoutMs: 20, retryFailedAfterMs: 0 })
  assert.equal(await resolvePlace('Pune', deps((async () => new Response('busy', { status: 503 })) as typeof fetch)), null)
  assert.equal(await resolvePlace('Pune', deps((async () => { throw new Error('socket hang up') }) as typeof fetch)), null)
  assert.equal(await resolvePlace('Pune', deps((async () => new Response('{"error":"Unable to geocode"}', { status: 200 })) as typeof fetch)), null)
  assert.equal(await resolvePlace('Pune', deps((async () => new Response('<html>', { status: 200 })) as typeof fetch)), null)
  const hang = ((_: unknown, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as typeof fetch
  const t0 = Date.now(); assert.equal(await resolvePlace('Pune', deps(hang)), null); assert.ok(Date.now() - t0 < 2_000)
  assert.equal(knownPlace('Pune'), null)                      // a failure is never remembered as an answer
  const f = fixtureFetch(); assert.equal((await resolvePlace('Pune', { ...fastDeps(f), retryFailedAfterMs: 0 }))?.place.city, 'Pune')   // the service is back: resolved
})
test('a failure is not retried on every call: it rests for a while', async () => {
  let n = 0
  const down = (async () => { n++; return new Response('busy', { status: 503 }) }) as typeof fetch
  const deps = { fetchImpl: down, sleep: async () => {}, store: null }
  assert.equal(await resolvePlace('Pune', deps), null); assert.equal(await resolvePlace('Pune', deps), null)
  assert.equal(n, 1)
})
test('nothing found is an answer (null), remembered so it is not asked again', async () => {
  const f = fixtureFetch()
  assert.equal(await resolvePlace('Qwzxv Nowhereville', fastDeps(f)), null)
  assert.equal(await resolvePlace('Qwzxv Nowhereville', fastDeps(f)), null)
  assert.equal(f.calls.length, 1)
})
test('a shop, a street or a building of that name is not a place; malformed rows are skipped, valid neighbours kept', async () => {
  const shop = { lat: '1', lon: '2', category: 'shop', type: 'bakery', addresstype: 'shop', name: 'Pune', display_name: 'Pune, High Street', address: { shop: 'Pune', country: 'Nowhere', country_code: 'xx' } }
  const f = fixtureFetch({ 'pune bakery': [shop], mixed: [null, 7, { name: 'x' }, { ...shop, lat: 'north' }, ...(await import('./helpers/geo-fixture.ts')).NOMINATIM_FIXTURE['Mumbai']] })
  assert.equal(await resolvePlace('Pune Bakery', fastDeps(f)), null)
  assert.equal((await resolvePlace('mixed', fastDeps(f)))?.place.city, 'Mumbai')
})
test('text that cannot be a place is refused without a request', async () => {
  const f = fixtureFetch()
  for (const t of ['', '   ', '12345', 'x'.repeat(200), 'https://example.com/a?b=c', 'a\nb']) assert.equal(await resolvePlace(t, fastDeps(f)), null, JSON.stringify(t))
  assert.equal(f.calls.length, 0)
})
test('an aborted caller gets null and sends nothing', async () => {
  const f = fixtureFetch(); const ac = new AbortController(); ac.abort()
  assert.equal(await resolvePlace('Pune', { ...fastDeps(f), signal: ac.signal }), null)
  assert.equal(f.calls.length, 0)
})
test('persistent cache: a second process reads the saved answer and sends nothing; a broken file is ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'geo-cache-')); const path = join(dir, 'places.json')
  try {
    const f1 = fixtureFetch()
    const a = await resolvePlace('London', { fetchImpl: f1.fetchImpl, sleep: async () => {}, store: filePlaceStore(path) })
    await resolvePlace('Qwzxv Nowhereville', { fetchImpl: f1.fetchImpl, sleep: async () => {}, store: filePlaceStore(path) })
    assert.equal(f1.calls.length, 2)
    assert.match(readFileSync(path, 'utf8'), /Ontario/)
    resetGeo()                                                    // "another process": nothing in memory
    const f2 = fixtureFetch()
    const b = await resolvePlace('london', { fetchImpl: f2.fetchImpl, sleep: async () => {}, store: filePlaceStore(path) })
    assert.equal(await resolvePlace('Qwzxv Nowhereville', { fetchImpl: f2.fetchImpl, sleep: async () => {}, store: filePlaceStore(path) }), null)
    assert.equal(f2.calls.length, 0); assert.deepEqual(b, a)
    assert.equal(namesakes(knownPlace('London')!).length, 1)      // the candidates survive the round trip
    resetGeo(); writeFileSync(path, '{not json')
    const f3 = fixtureFetch()
    assert.equal((await resolvePlace('Pune', { fetchImpl: f3.fetchImpl, sleep: async () => {}, store: filePlaceStore(path) }))?.place.city, 'Pune')
    assert.equal(f3.calls.length, 1)
    assert.match(readFileSync(path, 'utf8'), /Maharashtra/)       // and the file is usable again
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('a saved answer older than its lifetime is asked again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'geo-cache-')); const path = join(dir, 'places.json')
  try {
    let clock = Date.UTC(2026, 0, 1); const f = fixtureFetch()
    const deps = () => ({ fetchImpl: f.fetchImpl, sleep: async () => {}, now: () => clock, store: filePlaceStore(path) })
    await resolvePlace('Pune', deps()); resetGeo(); clock += 400 * 86_400_000
    await resolvePlace('Pune', deps())
    assert.equal(f.calls.length, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
test('resolvePlaces: several places, each once, a failure of one never loses the others', async () => {
  const base = fixtureFetch()
  const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('q=Mumbai')) return new Response('busy', { status: 503 })
    return base.fetchImpl(input, init)
  }) as typeof fetch
  const got = await resolvePlaces(['Pune', 'Mumbai', 'Pune', '', 'Paris'], { fetchImpl: flaky, sleep: async () => {}, store: null })
  assert.deepEqual(got.map(r => r?.place.city ?? null), ['Pune', null, 'Pune', null, 'Paris'])
  assert.equal(base.calls.length, 2)
})
test('the words a request opens with are asked too ("<City> dental practices ..."), longest run first', async () => {
  assert.deepEqual(openingNamesIn('Tallinn dental practices hiring a receptionist. We sell software.'), ['Tallinn', 'We'].filter(x => x.length >= 3))
  assert.deepEqual(openingNamesIn('Austin B2B SaaS companies hiring'), ['Austin'])
  assert.deepEqual(openingNamesIn('find clinics in Leeds'), [])
  const f = fixtureFetch()
  await primeRequestPlaces('Tallinn dental practices hiring a receptionist', [], fastDeps(f))
  assert.deepEqual(f.calls.map(c => new URL(c.url).searchParams.get('q')), ['Tallinn'])
  assert.equal(knownPlace('Tallinn')?.place.country_code, 'EE')
})
test('a short time budget ends the priming without failing the caller', async () => {
  const slow = ((_: unknown, init?: RequestInit) => new Promise<Response>((_, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as typeof fetch
  const t0 = Date.now()
  await primeRequestPlaces('clinics in Tallinn or Accra', ['Pune'], { fetchImpl: slow, sleep: async () => {}, store: null, budgetMs: 60 })
  assert.ok(Date.now() - t0 < 1_500); assert.equal(knownPlace('Pune'), null)
})
test('a synchronous reader sees what another worker saved, without a request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'geo-cache-')); const path = join(dir, 'places.json'); const before = process.env.DAZL_GEO_CACHE_PATH
  try {
    process.env.DAZL_GEO_CACHE_PATH = path
    const f = fixtureFetch()
    await resolvePlace('Accra', { fetchImpl: f.fetchImpl, sleep: async () => {} })   // "another worker": writes the default file
    resetGeo()                                                                      // this process knows nothing
    assert.equal(knownPlace('Accra')?.place.country_code, 'GH')                     // read from the file on the miss
    assert.equal(f.calls.length, 1)
  } finally { if (before === undefined) delete process.env.DAZL_GEO_CACHE_PATH; else process.env.DAZL_GEO_CACHE_PATH = before; rmSync(dir, { recursive: true, force: true }); resetGeo() }
})
