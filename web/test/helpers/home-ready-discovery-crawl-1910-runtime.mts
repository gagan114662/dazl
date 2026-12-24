import { Resolver } from 'node:dns/promises'
import { enrichmentsForLeads } from '../../lib/connectors/store.ts'
import { leadCardSummary } from '../../lib/scan/lead-card.ts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import type { DiscoverResult } from '../../lib/discover/agent.ts'
import { saveKey } from '../../lib/llm/key-store.ts'
import { homeReady } from '../../lib/outreach/home-ready.ts'
import { claimKeyedJob, runJob } from '../../lib/scan/runner.ts'
import { createQueryJob, listLeads } from '../../lib/scan/store.ts'
import { setScanDb } from './tenant-route-db.ts'
import { publicDns } from './public-dns.ts'

publicDns()

for (const dns of ['mx_found', 'no_mx', 'unfinished', 'timeout_then_mx'] as const) test(`#1980 a crawled published address keeps its separate DNS result (${dns})`, async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  setScanDb(db)
  const tenant = 'T'
  const master = randomBytes(32)
  saveKey(db, tenant, 'anthropic', 'sk-ant-test', master)
  const company = 'Fern Dental'
  const place = 'Austin, TX'
  const host = 'fern-dental.example'
  const queries: string[] = []
  t.mock.method(Resolver.prototype, 'resolveMx', async (domain: string) => {
    queries.push(domain)
    if (dns === 'unfinished' || (dns === 'timeout_then_mx' && queries.length === 1)) {
      throw Object.assign(new Error('queryMx timed out'), { code: 'ETIMEOUT' })
    }
    return dns === 'no_mx' ? [{ exchange: '', priority: 0 }] : [{ exchange: `mx.${host}`, priority: 1 }]
  })
  const origin = 'https://' + host
  const evidence = origin + '/careers'
  const signal = 'Hiring a Dental Receptionist'
  const quote = company + ' is hiring a Dental Receptionist in ' + place
  const day = new Date(Date.now() - 5 * 86_400_000)
  const posted = new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(day)
  const address = 'dana.ruiz@' + host
  const jobId = createQueryJob(db, tenant, { query: 'Dentists in ' + place, seller: 'Dental supplies' })
  db.prepare('UPDATE scan_jobs SET icp = ?, icp_inferred = 1 WHERE id = ?')
    .run(JSON.stringify({ who: ['Practice Manager'], where: [place] }), jobId)
  const job = claimKeyedJob(db, jobId)
  assert.ok(job)
  const found: DiscoverResult = {
    leads: [{ company, domain: host, signal, signal_date: day.toISOString().slice(0, 10), evidence_url: evidence,
      evidence_quote: quote, person: null, title: null, person_source_url: null, linkedin_url: null,
      email: null, email_source_url: null, confidence: 'high', why: 'hiring' }],
    seen: [{ url: evidence, title: company, page_age: null, text: 'Posted on ' + posted + '. ' + quote }],
    usage: { input_tokens: 1_000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 },
    stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  const pages = new Map([
    [evidence, '<html><body>' + quote + ' <a href="' + origin + '/">Fern Dental</a></body></html>'],
    [origin + '/robots.txt', 'User-agent: *\nAllow: /'],
    [origin + '/', '<html><body><h1>Fern Dental</h1><p>100 Example Avenue, Austin, TX 78702, United States.</p><a href="/team">Our team</a></body></html>'],
    [origin + '/team', '<html><body><p>Our local clinic has served the neighbourhood for many years. We welcome new patients and offer appointments for families throughout the week.</p><article><h2>Dana Ruiz</h2><p>Practice Manager</p><a href="mailto:' + address + '">' + address + '</a></article></body></html>'],
  ])
  assert.equal(await runJob(db, job, {
    master, discover: true, discoverImpl: async () => found, enrichImpl: null,
    fetchImpl: async (input, init) => {
      if (String(input) === 'https://api.anthropic.com/v1/messages' && init?.body &&
            JSON.parse(String(init.body)).model === 'claude-haiku-5-5') {
          return Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }],
            usage: { input_tokens: 0, output_tokens: 0 } })
        }
      return new Response('no', { status: 403 })
    },
    crawlGet: async url => ({ status: pages.has(url) ? 200 : 404, body: pages.get(url) ?? '', finalUrl: url }),
  }), 'done')
  const routed = dns === 'mx_found' || dns === 'timeout_then_mx'
  assert.deepEqual(queries, dns === 'unfinished' || dns === 'timeout_then_mx' ? [host, host] : [host])
  const at = Math.floor(Date.now() / 1_000)
  const result = await homeReady(tenant, at)
  assert.equal(result.judged, 1)
  const [lead] = listLeads(db, tenant, jobId, 50, false) as (Parameters<typeof leadCardSummary>[0] & { id: string })[]
  assert.ok(lead)
  const enrichments = enrichmentsForLeads(db, tenant, [lead.id])[lead.id] ?? []
  assert.deepEqual(enrichments.filter(row => row.kind === 'deliverability').map(row => row.value),
    dns === 'unfinished' ? [] : [`@${host}|${routed ? 'mx_found' : 'no_mx'}`])
  const route = leadCardSummary({ ...lead, enrichments }).route
  assert.equal(route?.email, address)
  assert.equal(result.ready, routed ? 1 : 0)
  if (routed) {
    assert.match(route?.deliverability.text ?? '', /mail server found, mailbox not checked/i)
    assert.deepEqual(result.scans, [{ job_id: jobId, ready: 1 }])
    assert.equal(result.companies[0]?.details?.email, address)
    assert.equal(result.companies[0]?.details?.email_routing_only, true)
  } else {
    assert.equal(result.companies[0]?.reason, dns === 'no_mx' ? "email can't receive mail" : 'work email not confirmed')
  }
})
