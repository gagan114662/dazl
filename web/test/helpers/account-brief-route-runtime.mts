// The REAL brief route (#2350) on an in-memory store with every migration: the lead is the anonymised funding post in
// test/fixtures/lead-dates-2250. Any network call fails the run, so the route provably publishes and sends nothing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { createJob } from '../../lib/scan/store.ts'
import { unzip } from './unzip.ts'
import { GET } from '../../app/api/leads/[lead]/brief/route.ts'

const fetchCalls: string[] = []
globalThis.fetch = (async (u: unknown) => { fetchCalls.push(String(u)); throw new Error('Unexpected network call') }) as typeof fetch
const post = JSON.parse(readFileSync(new URL('../fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as { url: string; company: string }
const QUOTE = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital"
const SIGNAL = 'Fieldcrew raised a $10M Series A led by Harbor Point Capital.'
// Internal notes a lead carries: the saved grade's reasoning, the timing reader's note and a raw research payload.
const INTERNAL = ['GRADE-NOTE fit 5 because the founder posted', 'TIMING-NOTE read from the byline', 'RESEARCH-PAYLOAD raw']
const hex = () => randomBytes(12).toString('hex')
const get = (lead: string, query = '') => GET(new NextRequest(`http://localhost/api/leads/${lead}/brief${query}`, { method: 'GET' }), { params: Promise.resolve({ lead }) })

function store() {
  const db = new Database(':memory:'); migrateAllSqlite(db); setScanDb(db); setUser({ id: 'A', business_name: 'Fixture' })
  const job = createJob(db, 'A', { business_name: 'Fixture', industry: 'construction software', location: 'Anywhere' })
  db.prepare("UPDATE scan_jobs SET status = 'running', attempts = 1 WHERE id = ?").run(job)
  const put = (quarantined: number | null, review: string | null = null) => {
    const id = hex()
    db.prepare(`INSERT INTO leads (id, scan_job_id, company, company_domain, source_kind, signal, source_url, evidence_excerpt, event_date,
      event_date_proof, score, why, timing_note, quarantined_at, review_reason) VALUES (?, ?, ?, 'fieldcrew.example', 'discover', ?, ?, ?, '2026-03-25', 'page_bound', 80, ?, ?, ?, ?)`)
      .run(id, job, post.company, SIGNAL, post.url, QUOTE, INTERNAL[0], INTERNAL[1], quarantined, review)
    const fact = db.prepare(`INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, confidence, source_url, source_date, retrieved_at)
      VALUES (?, ?, 'A', ?, ?, ?, ?, NULL, ?, '2026-12-20', 1798000000)`)
    fact.run(hex(), id, 'discover', 'person', 'Dana Ruiz, Founder & CEO', 'named on a public page', post.url)
    fact.run(hex(), id, 'sitecrawl', 'industry', 'Construction payroll software', null, 'https://www.fieldcrew.example/')
    fact.run(hex(), id, 'discover', 'research', INTERNAL[2], null, post.url)
    return id
  }
  return { db, saved: put(null), rejected: put(1798000000), inReview: put(null, 'quote_unconfirmed') }
}

function parseCsv(csv: string): string[][] {
  const rows: string[][] = []; let cur: string[] = [], f = '', q = false
  for (let i = 0; i < csv.length; i++) { const c = csv[i]
    if (q) { if (c === '"' && csv[i + 1] === '"') { f += '"'; i++ } else if (c === '"') q = false; else f += c }
    else if (c === '"') q = true; else if (c === ',') { cur.push(f); f = '' } else if (c === '\n') { cur.push(f); rows.push(cur); cur = []; f = '' } else if (c !== '\r') f += c }
  return rows
}

test('a saved lead\'s Word brief and CSV state each fact with its page, and none of the lead\'s internal notes', async () => {
  const { saved } = store()
  const word = await get(saved)
  assert.equal(word.status, 200)
  assert.equal(word.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(word.headers.get('content-disposition'), 'attachment; filename="dazl-brief-fieldcrew.docx"')
  const document = unzip(Buffer.from(await word.arrayBuffer())).get('word/document.xml')!.toString('utf8')
  for (const text of ['Account brief: Fieldcrew', SIGNAL, 'Named on the source page: Dana Ruiz, Founder &amp; CEO', 'Event date: 2026-03-25'])
    assert.ok(document.includes(text), text)
  const sheet = await get(saved, '?format=csv')
  assert.equal(sheet.status, 200)
  const csv = await sheet.text()
  assert.deepEqual(parseCsv(csv.replace(/^\uFEFF/, '')), [
    ['Section', 'Statement', 'Source page', 'Date (proved on the source page)'],
    ['Why now', SIGNAL, post.url, '2026-03-25'],
    ['Why now', `The source says: “${QUOTE}”`, post.url, '2026-03-25'],
    ['Company', 'Website: fieldcrew.example', 'https://fieldcrew.example/', ''],
    ['Company', 'Industry: Construction payroll software', 'https://www.fieldcrew.example/', ''],
    ['Contact', 'Named on the source page: Dana Ruiz, Founder & CEO', post.url, ''],
  ])
  for (const note of INTERNAL) assert.equal(document.includes(note) || csv.includes(note), false, note)
  assert.deepEqual(fetchCalls, [])
})

test('#2347: the printable brief matches Word and keeps its workspace access rules', async () => {
  const { db, saved } = store()
  const print = await get(saved, '?format=print')
  assert.equal(print.status, 200)
  assert.match(print.headers.get('content-type') ?? '', /text\/html/)
  assert.equal(print.headers.get('cache-control'), 'no-store')
  assert.match(print.headers.get('content-security-policy') ?? '', /default-src 'none'/)
  const markup = await print.text()
  const word = await get(saved)
  const parts = unzip(Buffer.from(await word.arrayBuffer()))
  const document = parts.get('word/document.xml')!.toString('utf8')
  const sources = [...markup.matchAll(/<a class="source" href="([^"]+)"/g)].map(match => match[1])
  const wordSources = [...document.matchAll(/<w:hyperlink[^>]*>.*?<w:t xml:space="preserve">([^<]*)<\/w:t>/g)].map(match => match[1])
  assert.deepEqual(sources, wordSources)
  assert.equal(sources.length, 5)
  for (const fact of [SIGNAL, 'Named on the source page: Dana Ruiz, Founder &amp; CEO', '2026-03-25']) {
    assert.ok(markup.includes(fact) && document.includes(fact), fact)
  }
  const verified = 'Event date: 2026-03-25, as the source page shows it.'
  assert.ok(markup.includes(verified) && document.includes(verified))
  db.prepare('UPDATE leads SET event_date = NULL, event_date_proof = NULL WHERE id = ?').run(saved)
  const undatedPrint = await get(saved, '?format=print')
  const undatedWord = await get(saved)
  assert.equal(undatedPrint.status, 200)
  assert.equal(undatedWord.status, 200)
  const undatedDocument = unzip(Buffer.from(await undatedWord.arrayBuffer())).get('word/document.xml')!.toString('utf8')
  for (const format of [await undatedPrint.text(), undatedDocument]) {
    assert.match(format, /Event date: not confirmed on the source page\./)
    assert.ok(format.includes(SIGNAL))
    assert.doesNotMatch(format, /2026-03-25/)
  }
  for (const note of INTERNAL) assert.equal(markup.includes(note), false, note)
  setUser({ id: 'B', business_name: 'Other fixture' })
  assert.equal((await get(saved, '?format=print')).status, 404)
  assert.deepEqual(fetchCalls, [])
})

test('a rejected lead gets no brief in any format', async () => {
  const { rejected } = store()
  for (const query of ['', '?format=csv', '?format=print']) {
    const res = await get(rejected, query)
    assert.equal(res.status, 409)
    assert.match((await res.json() as { error: string }).error, /rejected/)
  }
})

test('a lead waiting for review gives neither its signal, its quote nor its date until someone checks its source', async () => {
  const { inReview } = store()
  const word = await get(inReview)
  assert.equal(word.status, 200)
  const document = unzip(Buffer.from(await word.arrayBuffer())).get('word/document.xml')!.toString('utf8')
  const csv = await (await get(inReview, '?format=csv')).text()
  const print = await (await get(inReview, '?format=print')).text()
  for (const held of [SIGNAL, 'Harbor Point Capital', '2026-03-25']) assert.equal(document.includes(held) || csv.includes(held) || print.includes(held), false, held)
  assert.match(document, /Event date: not confirmed on the source page\./)
  assert.match(document, /This lead is waiting for your review/)
  assert.ok(csv.includes('Website: fieldcrew.example'), 'its sourced company facts still come through')
})
