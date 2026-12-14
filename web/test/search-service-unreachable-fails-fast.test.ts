// 2026-12-14: prod pointed HERMES_SEARCH_URL at an address nothing listened on. Every batch hung in SYN-SENT
// through 8 source retries and 4 batch retries, so a search spent about 7 minutes and then failed. A dead
// address must now fail the search at once, and a live server (even one that answers 404 on /) must not.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import http from 'node:http'
import { searchServiceReachable } from '../lib/search/hermes-search.ts'

const closedPort = async (): Promise<number> => {
  const s = net.createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port; await new Promise<void>(r => s.close(() => r())); return port
}

test('a search address nothing listens on is reported unreachable within seconds', async () => {
  const port = await closedPort(), started = Date.now()
  assert.equal(await searchServiceReachable(`http://127.0.0.1:${port}`, undefined, 1), false)
  assert.ok(Date.now() - started < 5000, 'fails fast instead of waiting out the retries')
})

test('a live search server counts as reachable even when / answers 404, and the answer is kept for a minute', async () => {
  let hits = 0
  const server = http.createServer((_, res) => { hits++; res.statusCode = 404; res.end('no') })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`
  try {
    assert.equal(await searchServiceReachable(base, undefined, 1_000), true)
    assert.equal(await searchServiceReachable(base, undefined, 30_000), true)
    assert.equal(hits, 1, 'second check inside the minute reuses the first answer')
  } finally { await new Promise<void>(r => server.close(() => r())) }
})

test('a cancelled search stays cancelled rather than being reported as unreachable', async () => {
  const port = await closedPort(), ctl = new AbortController(); ctl.abort()
  await assert.rejects(searchServiceReachable(`http://127.0.0.1:${port}`, ctl.signal, 2))
})
