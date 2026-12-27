import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import * as brief from '../../app/api/leads/[lead]/brief/route.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { PAGE_PROVEN_EMAIL_LABEL } from '../../lib/discover/card.ts'
import { SUBSCRIPTION_MODEL } from '../../lib/llm/subscription-provider.ts'
import { createJob } from '../../lib/scan/store.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'

const post = JSON.parse(readFileSync(new URL('../fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as { url: string; company: string; title: string; blocks: string[] }
const hex = () => randomBytes(12).toString('hex')

test('POST /api/leads/[lead]/brief answers from a saved public source, refuses foreign IDs and honors the existing model limit', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  setScanDb(db)
  const job = createJob(db, 'A', { business_name: 'Fixture', industry: 'construction software', location: 'Anywhere' })
  db.prepare("UPDATE scan_jobs SET status = 'running', attempts = 1 WHERE id = ?").run(job)
  const saved = hex()
  const domain = new URL(post.url).hostname.replace(/^www\./, '')
  const author = JSON.parse(post.blocks[0]).author as { name: string; jobTitle: string }
  const email = `${author.name.toLowerCase().replace(/ /g, '.')}@${domain}`
  const signal = `${post.title}. Press contact: ${email}`
  const quote = `For interviews, contact ${author.name} at ${email}.`
  db.prepare(`INSERT INTO leads (id, scan_job_id, company, company_domain, source_kind, signal, evidence_excerpt, source_url, score)
    VALUES (?, ?, ?, ?, 'discover', ?, ?, ?, 80)`).run(saved, job, post.company, domain, signal, quote, post.url)
  const enrich = db.prepare(`INSERT INTO lead_enrichments
    (id, lead_id, tenant_id, connector, kind, value, label, source_url, source_date, retrieved_at)
    VALUES (?, ?, 'A', 'discover', ?, ?, ?, ?, '2026-03-25', 1774396800)`)
  enrich.run(hex(), saved, 'person', `${author.name}, ${author.jobTitle}`, 'named on a public page', post.url)
  enrich.run(hex(), saved, 'email', email, PAGE_PROVEN_EMAIL_LABEL, post.url)
  enrich.run(hex(), saved, 'industry', 'Construction payroll software', 'industry on the company blog', post.url)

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
  await t.test('a question with no matching saved topic cannot turn a valid index into an answer', async () => {
    const before = requests.length
    for (const question of ['What is their annual software budget?', `What is their technology budget? Contact ${email}.`]) {
      const answer = await ask(question)
      assert.equal(answer.status, 200)
      assert.equal((await answer.json()).facts.length, 0, 'an unrelated fact must not answer the question')
    }
    assert.equal(requests.length, before, 'unknown topics stop before dispatch')
  })

  await t.test('the linked answer stays verbatim, but the model receives no saved contact data', async () => {
    const answer = await ask('Why was this company picked?')
    assert.equal(answer.status, 200)
    assert.equal(answer.headers.get('cache-control'), 'no-store')
    const prompt = requests.at(-1)!
    assert.ok(!prompt.includes(email) && !prompt.includes(author.name), 'the prompt must omit saved contact data')
    assert.deepEqual(await answer.json(), { facts: [{ section: 'why', text: signal, source: post.url, date: null }] })
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)!), {
      topic: 'match', candidates: [{ id: 0, kind: 'signal' }],
    })
  })

  await t.test('a saved press-contact quote cannot stand in for the match reason', async () => {
    modelText = '[1]'
    const answer = await ask(why)
    assert.equal(answer.status, 503, 'selecting the excerpt instead of the saved match signal must fail closed')
    assert.deepEqual(await answer.json(), { error: 'dazl could not answer this question right now.' })
  })

  await t.test('with an excerpt but no match signal the answer is unknown without model dispatch', async () => {
    db.prepare('UPDATE leads SET signal = ? WHERE id = ?').run(' ', saved)
    try {
      modelText = '[0]'
      const before = requests.length
      const answer = await ask(why)
      assert.equal(answer.status, 200)
      assert.equal((await answer.json()).facts.length, 0, 'an excerpt alone does not establish why the lead matched')
      assert.equal(requests.length, before)
    } finally { db.prepare('UPDATE leads SET signal = ? WHERE id = ?').run(signal, saved) }
  })

  await t.test('a known topic cannot select another saved topic', async () => {
    const website = 'What is their website?'
    modelText = '[0]'
    assert.equal((await ask(website)).status, 503, 'a saved match fact cannot answer a website question')
    modelText = '[1]'
    assert.deepEqual(await (await ask(website)).json(), { facts: [{ section: 'company', text: `Website: ${domain}`, source: `https://${domain}/`, date: null }] })
    modelText = '[2]'
    assert.deepEqual(await (await ask('What industry are they in?')).json(), { facts: [{ section: 'company', text: 'Industry: Construction payroll software', source: post.url, date: null }] })
    const before = requests.length
    assert.deepEqual(await (await ask('What technologies do they use?')).json(), { facts: [] })
    assert.equal(requests.length, before, 'a known topic with no saved fact stops before dispatch')
  })

  await t.test('an empty answer is unknown; an invalid citation and budget refusal stay errors', async () => {
    modelText = '[]'
    const unknown = await ask(why)
    assert.equal(unknown.status, 200)
    assert.deepEqual(await unknown.json(), { facts: [] })
    modelText = '[999]'
    assert.equal((await ask(why)).status, 503, 'an unsupported citation must not be shown as an answer')
    const before = requests.length
    process.env.DAZL_OWNER_DAY_MAX_USD = '0.000001'
    try {
      assert.equal((await ask(why)).status, 429)
      assert.equal(requests.length, before, 'a workspace at its limit makes no model call')
    } finally { delete process.env.DAZL_OWNER_DAY_MAX_USD }
  })

  await t.test('without a subscription the answer is unavailable, with no API-key fallback', async t => {
    delete process.env.DAZL_HERMES_GATEWAY_TOKEN
    process.env.DAZL_MODEL_ACCESS = 'api_key'
    process.env.DAZL_TRIAL_ANTHROPIC_KEY = hex()
    const fetch = t.mock.method(globalThis, 'fetch')
    const answer = await ask(why)
    assert.equal(answer.status, 503)
    assert.deepEqual(await answer.json(), { error: 'dazl could not answer this question right now.' })
    assert.equal(fetch.mock.callCount(), 0, 'the route must not dispatch through an API key')
  })
})
