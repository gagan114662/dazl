// #2550 step 1: "Deliver any search's full matching list with contacts, paged and downloadable, in seconds. Never cap it at what
// research reached." The real download route, on the companies a search host answered (test/fixtures/company-list-1910.json, a recorded
// answer of ops/company_base.py with its emails and phones replaced). In-memory database; the only network is the stubbed search host.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { createJob } from '../../lib/scan/store.ts'

process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
const { GET } = await import('../../app/api/scan/companies/export/route.ts')
const { GET: companiesPage } = await import('../../app/api/scan/companies/route.ts')

type Row = { id: string; name: string; website: string | null; listed_email: string | null; listed_phone: string | null; city: string | null }
const recorded = JSON.parse(readFileSync(new URL('../fixtures/company-list-1910.json', import.meta.url), 'utf8')) as { id: string; release: string; rows: Row[] }
const rows = recorded.rows
const A = { id: 'owner-a', business_name: 'Window cleaning' }, B = { id: 'owner-b', business_name: 'Other account' }

// The search host as ops/company_base.py answers it. GET /companies/{id}/rows: the whole list in one answer, one JSON line a company after
// one head line, sent in parts of `part` bytes so lines are split between parts. GET /companies/{id}: rows from offset, at most `limit`
// (`most` is how many it sends in one answer, whatever was asked). Both answer 404 list_not_kept for a list it no longer keeps.
// `paged`: a host from before the whole-list read, which answers that read as an unknown path. `failAt` fails the answer that starts at
// that row; `cutAt` breaks the whole-list answer after that row; `holds` is how many companies the host has.
let asked: string[] = []
let stopped = false
function host({ most = 400, gone = false, failAt = -1, cutAt = -1, holds = rows.length, paged = false, part = 7, from = recorded } = {}) {
  asked = []; stopped = false
  globalThis.fetch = (async (input: unknown) => {
    const u = new URL(String(input))
    asked.push(u.pathname + u.search)
    if (u.hostname !== 'search.fixture.test') throw new Error(`unexpected request ${u.href}`)
    if (u.pathname === `/companies/${from.id}/rows`) {
      if (paged) return new Response('404: Not Found', { status: 404, headers: { 'content-type': 'text/plain' } })
      if (gone) return Response.json({ error: 'list_not_kept' }, { status: 404 })
      if (failAt === 0) return Response.json({ error: 'company_base_unavailable' }, { status: 503 })
      const kept = from.rows.slice(0, holds)
      const lines = [{ id: from.id, release: from.release, total: kept.length, kept: kept.length }, ...kept].map((r, i) => ({ text: JSON.stringify(r) + '\n', row: i }))
      const at = cutAt < 0 ? lines.length : cutAt + 1
      const bytes = new TextEncoder().encode(lines.slice(0, at).map(l => l.text).join(''))
      let sent = 0
      return new Response(new ReadableStream<Uint8Array>({
        pull(out) {
          if (sent >= bytes.length) return at < lines.length ? out.error(new Error('host broke off')) : out.close()
          out.enqueue(bytes.slice(sent, sent += part))
        },
        cancel() { stopped = true },
      }), { headers: { 'content-type': 'application/x-ndjson' } })
    }
    if (u.pathname !== `/companies/${from.id}`) throw new Error(`unexpected request ${u.href}`)
    if (gone) return Response.json({ error: 'list_not_kept' }, { status: 404 })
    const offset = Number(u.searchParams.get('offset')), limit = Number(u.searchParams.get('limit'))
    if (offset === failAt) return Response.json({ error: 'company_base_unavailable' }, { status: 503 })
    return Response.json({ id: from.id, release: from.release, offset, rows: from.rows.slice(0, holds).slice(offset, offset + Math.min(limit, most)) })
  }) as typeof fetch
}

function seed(from = recorded) {
  const db = new Database(':memory:')
  migrateAllSqlite(db); setScanDb(db)
  const job = createJob(db, A.id, { business_name: A.business_name, industry: 'property management', location: 'Hamilton' })
  // The list as the search saved it, its id and counts only, while its research is still running and has saved no lead.
  const list = { id: from.id, release: from.release, total: from.rows.length, kept: from.rows.length, with_website: from.rows.length, with_email: from.rows.length, places: ['Hamilton, Ontario, Canada'], kinds: ['property_management'] }
  db.prepare("UPDATE scan_jobs SET status='running', query='Property managers in Hamilton', live_progress=? WHERE id=?").run(JSON.stringify({ list }), job)
  return { db, job }
}
const get = (job: string) => GET(new NextRequest(`http://localhost/api/scan/companies/export?job_id=${job}`, { method: 'GET' }))

function parseCsv(csv: string): string[][] {
  const out: string[][] = []; let cur: string[] = [], f = '', q = false
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]
    if (q) { if (c === '"' && csv[i + 1] === '"') { f += '"'; i++ } else if (c === '"') q = false; else f += c }
    else if (c === '"') q = true; else if (c === ',') { cur.push(f); f = '' } else if (c === '\n') { cur.push(f); out.push(cur); cur = []; f = '' } else if (c !== '\r') f += c
  }
  return out
}

test('GET /api/scan/companies/export: every kept company of a search downloads in one file with its listed contacts, past one page and with no lead researched', async () => {
  const { db, job } = seed()
  setUser(A)
  const files: string[] = []
  // The host's whole-list read, and a host from before it paging 25 at a time: the same file.
  for (const [how, hostIs, reads] of [['one read', {}, [`/companies/${recorded.id}/rows`]],
    ['pages', { paged: true, most: 25 }, [`/companies/${recorded.id}/rows`, ...[0, 25, 50].map(o => `/companies/${recorded.id}?offset=${o}&limit=400`)]]] as const) {
    host(hostIs)
    const res = await get(job)
    assert.equal(res.status, 200, how)
    assert.match(res.headers.get('content-type') ?? '', /^text\/csv/)
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="dazl-companies-${job}.csv"`)
    const text = await res.text()
    files.push(text)
    assert.deepEqual(asked, reads, `${how}: the reads the host was asked for`)
    const [head, ...body] = parseCsv(text.replace(/^\uFEFF/, ''))
    const col = (start: string) => { const i = head.findIndex(h => h.startsWith(start)); assert.ok(i >= 0, `a ${start} column`); return i }
    const [name, email, phone, website, city, id, data] = ['Company', 'Listed Email', 'Listed Phone', 'Website', 'City', 'Listing ID', 'Data'].map(col)
    // 60 companies: all of them, in the list's own order, not the 50 one screen shows.
    assert.deepEqual(body.map(r => r[id]), rows.map(r => r.id), how)
    assert.deepEqual(body.map(r => [r[name], r[website], r[email], r[city]]), rows.map(r => [r.name, r.website ?? '', r.listed_email ?? '', r.city ?? '']))
    // Every recorded phone is +1 555 0100; a cell starting with + keeps the spreadsheet formula guard's apostrophe (lib/scan/csv.ts).
    assert.deepEqual(body.map(r => r[phone]), rows.map(r => r.listed_phone ? "'+1 555 0100" : ''))
    assert.match(head[email], /not checked/, 'a listed email is said to be unchecked')
    assert.match(head[phone], /not checked/, 'a listed phone is said to be unchecked')
    assert.ok(body.every(r => r[data] === 'Overture Maps Foundation, overturemaps.org, release 2026-12-16.0'), 'every row names the open data it is from')
  }
  assert.equal(files[0], files[1])
  assert.equal(db.prepare('SELECT COUNT(*) FROM leads').pluck().get(), 0)
})

// #2550: "put your crawled contacts into ... the CSV download ... only on-page, checked contacts, never guessed ones." The rows of
// test/fixtures/company-site-2550.json, a recorded answer of ops/company_base.py over a page cache of company-published pages.
test('each downloaded company carries the email and phone its own website publishes, the page they are on and the day it was read', async () => {
  const site = JSON.parse(readFileSync(new URL('../fixtures/company-site-2550.json', import.meta.url), 'utf8')) as typeof recorded
  const { job } = seed(site)
  setUser(A); host({ from: site })
  const [head, ...body] = parseCsv((await (await get(job)).text()).replace(/^\uFEFF/, ''))
  const col = (start: string) => { const i = head.findIndex(h => h.startsWith(start)); assert.ok(i >= 0, `a ${start} column`); return i }
  const [name, email, emailPage, phone, phonePage, read] = ['Company', 'Email on Its Website', 'Email Found On', 'Phone on Its Website', 'Phone Found On', 'Website Read On'].map(col)
  assert.match(head[email], /not checked/, 'an address read from a website is said to be unchecked')
  assert.match(head[phone], /not checked/, 'a number read from a website is said to be unchecked')
  const impressum = 'https://www.beispiel-metall.example/impressum/', hotel = 'https://hotel.example/contact', erosion = 'https://www.erosion.example/'
  assert.deepEqual(body.map(r => [r[name], r[email], r[emailPage], r[phone], r[phonePage], r[read]]), [
    ['Beispiel Metall', 'info@beispiel-metall.example', impressum, "'+49 (0) 3600 / 46 77 – 0", impressum, '2026-12-23'],
    ['Hotel', 'stay@hotel.example', hotel, '01803 555 225', hotel, '2026-12-22'],
    ['Erosion Control', 'office@erosion.example', erosion, '4035550022', erosion, '2026-12-23'],
    ['Not Read', '', '', '', '', ''],
  ])
})

test('contacts found on different pages are downloaded each beside its own page, in the same order', async () => {
  const site = JSON.parse(readFileSync(new URL('../fixtures/company-site-2550.json', import.meta.url), 'utf8')) as typeof recorded
  const two = { ...site, rows: [{ ...site.rows[1], site: { read: '2026-12-22', phones: [{ number: '01803 555 225', page: 'https://hotel.example/' }],
    emails: [{ address: 'stay@hotel.example', page: 'https://hotel.example/contact' }, { address: 'events@hotel.example', page: 'https://hotel.example/about' },
      { address: 'spa@hotel.example', page: 'https://hotel.example/contact' }] } }] } as unknown as typeof recorded
  const { job } = seed(two)
  setUser(A); host({ from: two })
  const [head, row] = parseCsv((await (await get(job)).text()).replace(/^\uFEFF/, ''))
  const cell = (start: string) => row[head.findIndex(h => h.startsWith(start))]
  assert.equal(cell('Email on Its Website'), 'stay@hotel.example; events@hotel.example; spa@hotel.example')
  assert.equal(cell('Email Found On'), 'https://hotel.example/contact; https://hotel.example/about; https://hotel.example/contact')
  assert.equal(cell('Phone Found On'), 'https://hotel.example/')
})

test('a list the search host no longer keeps, or a host that is away, is said instead of a shorter file', async () => {
  const { job } = seed()
  setUser(A)
  for (const paged of [false, true]) {
    host({ gone: true, paged })
    const gone = await get(job)
    assert.equal(gone.status, 410)
    assert.deepEqual(await gone.json(), { error: 'list_not_kept' })
    host({ failAt: 0, paged })
    const away = await get(job)
    assert.equal(away.status, 503)
    assert.deepEqual(await away.json(), { error: 'company_list_unavailable' })
  }
  // Once the file has begun, a host that breaks off, or holds fewer companies than the list, breaks the download.
  host({ cutAt: 30 })
  await assert.rejects((await get(job)).text())
  host({ holds: 50 })
  await assert.rejects((await get(job)).text())
  host({ paged: true, most: 25, failAt: 25 })
  await assert.rejects((await get(job)).text())
  host({ paged: true, most: 25, holds: 50 })
  await assert.rejects((await get(job)).text())
  // A download given up part-way stops the host's read.
  host({ part: 64 })
  const given = (await get(job)).body!.getReader()
  await given.read()
  await given.cancel()
  assert.ok(stopped, 'the host read stops with the download')
})

test("another account's search downloads nothing and answers like one that does not exist", async () => {
  const { job } = seed()
  host()
  setUser(B)
  const foreign = await get(job), unknown = await get('0123456789abcdef01234567')
  assert.equal(foreign.status, 404)
  assert.equal(await foreign.text(), await unknown.text())
  assert.deepEqual(asked, [], 'no company was read for the other account')
  setUser(null)
  assert.equal((await get(job)).status, 401)
})

// A list is no longer cut at 100,000, so it can hold over a million companies and the page route must reach all of them.
test('GET /api/scan/companies: a page past the millionth company of a long list is read', async () => {
  const { db, job } = seed()
  const list = JSON.parse((db.prepare('SELECT live_progress FROM scan_jobs WHERE id=?').get(job) as { live_progress: string }).live_progress).list
  db.prepare('UPDATE scan_jobs SET live_progress=? WHERE id=?').run(JSON.stringify({ list: { ...list, total: 1_289_462, kept: 1_289_462 } }), job)
  setUser(A); host()
  const res = await companiesPage(new NextRequest(`http://localhost/api/scan/companies?job_id=${job}&offset=1000000`, { method: 'GET' }))
  assert.equal(res.status, 200)
  assert.deepEqual(asked, [`/companies/${recorded.id}?offset=1000000&limit=50`])
})
