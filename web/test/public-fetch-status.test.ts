import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { pinnedHtmlRequest } from '../lib/net/public-fetch.ts'

test('#2253 an unsupported upstream status fails only that page and leaves the worker running', async () => {
  const server = createServer((req, res) => {
    const status = Number(req.url?.slice(1))
    res.writeHead(status, { 'content-type': 'text/html' })
    res.end('page')
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const read = (status: number) => pinnedHtmlRequest(
      new URL(`http://127.0.0.1:${address.port}/${status}`),
      [{ address: '127.0.0.1', family: 4 }], AbortSignal.timeout(3000),
    )
    await assert.rejects(read(999), /invalid_http_status/)
    for (const status of [204, 205, 304]) {
      const res = await read(status)
      assert.equal(res.status, status)
      assert.equal(res.body, null)
    }
    assert.equal((await read(599)).status, 599)
    assert.equal(await (await read(200)).text(), 'page')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
