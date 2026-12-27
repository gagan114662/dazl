import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import * as brief from '../../app/api/leads/[lead]/brief/route.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { SUBSCRIPTION_MODEL } from '../../lib/llm/subscription-provider.ts'
import { createJob } from '../../lib/scan/store.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'

const post = JSON.parse(readFileSync(new URL('../fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as { url: string; company: string; title: string }
const hex = () => randomBytes(12).toString('hex')

test('POST /api/leads/[lead]/brief answers from a saved public source, refuses foreign IDs and honors the existing model limit', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  setScanDb(db)
  const job = createJob(db, 'A', { business_name: 'Fixture', industry: 'construction software', location: 'Anywhere' })
  db.prepare("UPDATE scan_jobs SET status = 'running', attempts = 1 WHERE id = ?").run(job)
  const saved = hex()
  db.prepare(`INSERT INTO leads (id, scan_job_id, company, source_kind, signal, source_url, score) VALUES (?, ?, ?, 'discover', ?, ?, 80)`)
    .run(saved, job, post.company, post.title, post.url)

  const requests: string[] = []
  let modelText = '[0]'
  const gateway = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/health') {
      res.end(JSON.stringify({ subscription_auth: true, completion_contract: 'single-anthropic-v1', model: SUBSCRIPTION_MODEL, max_tokens: 4096, tool_calls: false, retries: 0 }))
    } else if (req.url === '/api/hermes/analyze' && req.method === 'POST') {
      let body = ''
      for await (const chunk of req) body += chunk
      requests.push(JSON.parse(body).prompt)
      res.end(JSON.stringify({ response: modelText, model: SUBSCRIPTION_MODEL, usage: { input_tokens: 120, output_tokens: 4 } }))
    } else { res.statusCode = 404; res.end('{}') }
  })
  await new Promise<void>(resolve => gateway.listen(0, '127.0.0.1', resolve))
  t.after(() => { gateway.closeAllConnections(); gateway.close() })
  const addr = gateway.address()
  assert.ok(addr && typeof addr !== 'string')
  process.env.DAZL_HERMES_SEARCH = '1'
  process.env.HERMES_GATEWAY_URL = `http://127.0.0.1:${addr.port}`
  process.env.DAZL_HERMES_GATEWAY_TOKEN = hex()
  delete process.env.DAZL_MODEL_ACCESS

  const ask = (question: string) => brief.POST(new NextRequest(`http://localhost/api/leads/${saved}/brief`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question }),
  }), { params: Promise.resolve({ lead: saved }) })

  const why = 'Why did this lead match?'
  setUser({ id: 'B', business_name: 'Other workspace' })
  assert.equal((await ask(why)).status, 404)
  assert.equal(requests.length, 0, 'looking up another workspace’s lead must stop before dispatch')

  setUser({ id: 'A', business_name: 'Fixture' })
  const answer = await ask(why)
  assert.equal(answer.status, 200)
  assert.equal(answer.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await answer.json(), { facts: [{ section: 'why', text: post.title, source: post.url, date: null }] })
  assert.deepEqual(JSON.parse(requests[0].split('\n').at(-1)!), {
    question: why, facts: [{ id: 0, text: post.title, date: null, section: 'why' }],
  })

  modelText = '[]'
  const unknown = await ask('What is their annual software budget?')
  assert.equal(unknown.status, 200)
  assert.deepEqual(await unknown.json(), { facts: [] })

  modelText = '[1]'
  assert.equal((await ask(why)).status, 503, 'an unsupported citation must not be shown as an answer')
  assert.equal(requests.length, 3)

  process.env.DAZL_OWNER_DAY_MAX_USD = '0.000001'
  assert.equal((await ask(why)).status, 429)
  assert.equal(requests.length, 3, 'a workspace at its limit makes no model call')
})
