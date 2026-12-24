// #2550 step 1: a search host's whole kept list comes in one read (ops/company_base.py, GET /companies/{id}/rows): one JSON line a
// company after one head line. Made-up companies; no network.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { companyRows, type ListedCompany } from '../lib/search/company-base.ts'

process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
const LIST = 'ab'.repeat(12)
const company = (i: number): ListedCompany => ({ id: `place-${i}`, name: i % 2 ? `Café Größe ${i}` : `東京ホテル ${i}`, category: 'hotel', website: `https://hotel${i}.example/`,
  own_site: true, listed_email: `desk@hotel${i}.example`, listed_phone: null, address: `${i} Rue de l'Église`, city: 'Montréal', region: 'QC', country: 'CA', locations: 1, sources: ['meta'], site: null, team: null })
const companies = Array.from({ length: 40 }, (_, i) => company(i))
// The kept file has no team reads (ops/list_pages.py adds them to a page of a list only), so its rows are written without one.
const file = (rows: ListedCompany[]) => new TextEncoder().encode([{ id: LIST, release: '2026-12-16.0', kept: rows.length }, ...rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'team')))].map(r => JSON.stringify(r) + '\n').join(''))

// The answer's bytes in parts of `part`, so lines and the characters in them are split between parts; `hold` stops sending at that byte.
function host(bytes: Uint8Array, { part = 1, hold = -1 } = {}) {
  const seen: { url: string; signal?: AbortSignal | null }[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    seen.push({ url: String(input), signal: init?.signal })
    let at = 0
    return new Response(new ReadableStream<Uint8Array>({
      pull(out) {
        if (at === hold) return new Promise<void>(() => {})
        if (at >= bytes.length) return out.close()
        out.enqueue(bytes.slice(at, at += part))
      },
    }), { headers: { 'content-type': 'application/x-ndjson' } })
  }) as typeof fetch
  return { seen, fetchImpl }
}

async function all(parts: AsyncGenerator<ListedCompany[], void> | null) {
  const out: ListedCompany[] = []
  for await (const part of parts!) out.push(...part)
  return out
}

test('#2550 a whole kept list is read in one answer, its head line left out, however the answer is split', async () => {
  for (const part of [1, 3, 64, 1 << 20]) {
    const { seen, fetchImpl } = host(file(companies), { part })
    assert.deepEqual(await all(await companyRows(LIST, fetchImpl)), companies, `parts of ${part} bytes`)
    assert.deepEqual(seen.map(s => s.url), [`http://search.fixture.test:8001/companies/${LIST}/rows`])
  }
})

test('#2550 a whole-list answer that sends what is not a company, or stops sending, breaks the read instead of ending it short', async () => {
  const garbled = new TextEncoder().encode(new TextDecoder().decode(file(companies)).replace(`"place-7"`, `"place-7`))
  await assert.rejects(all(await companyRows(LIST, host(garbled, { part: 64 }).fetchImpl)))
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { seen, fetchImpl } = host(file(companies), { part: 64, hold: 640 })
    const parts = (await companyRows(LIST, fetchImpl))!
    const read: ListedCompany[] = []
    const ended = (async () => { for await (const part of parts) read.push(...part) })()
    for (let i = 0; i < 20; i++) await new Promise(setImmediate)
    assert.ok(read.length > 0 && read.length < companies.length, 'the rows sent before the host stopped arrive')
    mock.timers.tick(8000)
    await assert.rejects(ended)
    assert.equal(seen[0].signal?.aborted, true, 'the answer is stopped')
  } finally {
    mock.timers.reset()
  }
})

test('#2550 a list the host no longer keeps is said; a host from before the whole-list read is read in pages', async () => {
  const gone = (async () => Response.json({ error: 'list_not_kept' }, { status: 404 })) as typeof fetch
  assert.equal(await companyRows(LIST, gone), null)
  const urls: string[] = []
  const older = (async (input: unknown) => {
    const u = new URL(String(input)); urls.push(u.pathname + u.search)
    if (u.pathname.endsWith('/rows')) return new Response('404: Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
    const offset = Number(u.searchParams.get('offset'))
    return Response.json({ rows: companies.slice(offset, offset + 15) })
  }) as typeof fetch
  assert.deepEqual(await all(await companyRows(LIST, older)), companies)
  assert.deepEqual(urls, [`/companies/${LIST}/rows`, ...[0, 15, 30, 40].map(o => `/companies/${LIST}?offset=${o}&limit=400`)])
  await assert.rejects(companyRows(LIST, (async () => Response.json({ error: 'company_base_unavailable' }, { status: 503 })) as typeof fetch))
})
