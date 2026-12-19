// #1672: the real app/api/csp-report route (see test/csp-1672.test.ts) on a throwaway SQLite store (the rate limit's table).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setDb, sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'

const route = await import('../../app/api/csp-report/route.ts')

test('csp report endpoint', async () => {
  const raw = new Database(':memory:'); migrateAllSqlite(raw); setDb(sqliteDb(raw))
  const lines: string[] = []
  const log = console.log
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  const report = { 'csp-report': { 'document-uri': 'https://dazl.test/app/leads/9f3c2a1b?job=secret-job', 'effective-directive': 'script-src-elem', 'blocked-uri': 'inline', disposition: 'report', 'script-sample': 'var customer = "Example Customer"' } }
  const post = (body: string | ReadableStream, h: Record<string, string> = {}, ip = '203.0.113.9') => route.POST(new NextRequest('https://dazl.test/api/csp-report', {
    method: 'POST', body, headers: { 'content-type': 'application/csp-report', host: 'dazl.test', 'x-forwarded-for': ip, ...h }, ...(typeof body === 'string' ? {} : { duplex: 'half' }) } as unknown as ConstructorParameters<typeof NextRequest>[1]))
  try {
    // a browser's report: with an Origin, with Sec-Fetch-Site, with neither; a session cookie changes nothing
    const ok = await post(JSON.stringify(report), { origin: 'https://dazl.test', 'sec-fetch-site': 'same-origin', cookie: 'dazl_session=' + 'a'.repeat(64) })
    assert.equal(ok.status, 204); assert.equal(await ok.text(), '', 'answers without a body')
    assert.equal((await post(JSON.stringify(report))).status, 204)
    assert.deepEqual(lines.map(l => JSON.parse(l)), Array(2).fill({ level: 'warn', type: 'csp_report', directive: 'script-src-elem', blocked: 'inline', path: '/app/leads/[id]', disposition: 'report' }))
    assert.doesNotMatch(lines.join('\n'), /9f3c2a1b|secret-job|Example Customer|aaaa/, 'no id, no query string, no script sample, no cookie')
    // another site cannot post here
    assert.equal((await post(JSON.stringify(report), { origin: 'https://evil.example' })).status, 403)
    assert.equal((await post(JSON.stringify(report), { origin: 'not a url' })).status, 403)
    assert.equal((await post(JSON.stringify(report), { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await post(JSON.stringify(report), { 'sec-fetch-site': 'same-site', origin: 'https://dazl.test' })).status, 403)
    // size: a declared length over the cap is refused before reading; an undeclared one stops being read past it
    assert.equal((await post(JSON.stringify({ ...report, pad: 'x'.repeat(9000) }))).status, 413)
    assert.equal((await post(JSON.stringify(report), { 'content-length': '999999' })).status, 413, 'declared too large: refused unread')
    let pulled = 0
    const endless = new ReadableStream({ pull(c) { pulled++; c.enqueue(new TextEncoder().encode('x'.repeat(1024))); if (pulled > 1000) c.close() } })
    assert.equal((await post(endless)).status, 413)
    assert.ok(pulled < 20, `stopped reading early (${pulled} KB pulled)`)
    assert.equal((await post('{not json')).status, 400)
    assert.equal((await post(JSON.stringify({ hello: 'world' }))).status, 400)
    assert.equal(lines.length, 2, 'refused reports log nothing')
    // 60 per IP per 10 minutes, counted in the shared rate_limits table
    const codes: number[] = []
    for (let i = 0; i < 62; i++) codes.push((await post(JSON.stringify(report), {}, '198.51.100.7')).status)
    assert.deepEqual([codes.filter(c => c === 204).length, codes.at(-1)], [60, 429])
    assert.equal(lines.length, 62)
  } finally { console.log = log; setDb(null) }
})
