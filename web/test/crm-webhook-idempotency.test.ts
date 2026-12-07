// GetFoolish/dazl-qa#36: every delivery to the generic CRM webhook carries a stable idempotency key, in the
// Idempotency-Key header and in the body's idempotency_key field. It is derived from the lead being delivered, so
// sending the same lead again (a retry, a second click, a later day) carries the same key and a different lead carries
// a different one; the receiver can drop the repeat. Stubbed fetch and DNS: no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pushLead, webhookIdempotencyKey, type CrmLead } from '../lib/crm/index.ts'
import type { Lookup } from '../lib/net/public-fetch.ts'

const pubLookup: Lookup = async () => [{ address: '93.184.216.34', family: 4 }]
const LEAD: CrmLead = { company: 'Acme Co', name: 'Ada Lovelace', contact: 'ada@acme.example', signal: 'hired VP Sales', source_url: 'https://x.com/1', fit: 5, intent: 4, why: 'why now' }
const CFG = { provider: 'webhook' as const, url: 'https://hooks.example/dazl' }

async function deliver(lead: CrmLead, status = 200) {
  let headers = new Headers(); let body: Record<string, unknown> = {}
  const f = async (_u: RequestInfo | URL, init?: RequestInit) => { headers = new Headers(init?.headers); body = JSON.parse(String(init?.body)); return new Response(status === 204 ? null : '{}', { status }) }
  let error: unknown = null
  try { await pushLead(CFG, lead, f as never, { lookup: pubLookup }) } catch (e) { error = e }
  return { header: headers.get('idempotency-key'), field: body.idempotency_key, at: body.at, body, error }
}

test('a webhook delivery carries the key in the Idempotency-Key header and the same key in the body', async () => {
  const d = await deliver(LEAD)
  assert.equal(d.error, null)
  assert.match(String(d.header), /^[0-9a-f]{64}$/)
  assert.equal(d.field, d.header)
  assert.equal(d.header, webhookIdempotencyKey(LEAD))
  // the rest of the payload is as before
  assert.equal(d.body.event, 'lead.pushed'); assert.equal(d.body.source, 'dazl')
  assert.deepEqual(d.body.lead, { company: 'Acme Co', name: 'Ada Lovelace', contact: 'ada@acme.example', signal: 'hired VP Sales', source_url: 'https://x.com/1', fit: 5, intent: 4, why: 'why now' })
})

test('the same lead sent again carries the same key, though the send time differs; a failed delivery carried it too', async () => {
  const first = await deliver(LEAD, 500)
  assert.ok(first.error, 'the endpoint answered 500: the push failed')
  await new Promise(r => setTimeout(r, 5))
  const again = await deliver({ ...LEAD })
  assert.notEqual(again.at, first.at, 'two separate sends')
  assert.equal(again.header, first.header)
  assert.equal(again.field, first.field)
})

test('a different lead, or the same lead with different content, carries a different key', async () => {
  const base = (await deliver(LEAD)).header
  const others: CrmLead[] = [
    { ...LEAD, company: 'Other Co' },
    { ...LEAD, contact: null },
    { ...LEAD, signal: 'opened a second office' },
    { ...LEAD, source_url: 'https://x.com/2' },
    { ...LEAD, fit: 4 },
  ]
  const keys = new Set([base])
  for (const o of others) keys.add((await deliver(o)).header)
  assert.equal(keys.size, others.length + 1)
})

test('fields that are sent the same way give the same key: a missing score and a null score are both sent as null', () => {
  const bare = { company: LEAD.company, name: LEAD.name, contact: LEAD.contact, signal: LEAD.signal, source_url: LEAD.source_url }
  assert.equal(webhookIdempotencyKey(bare), webhookIdempotencyKey({ ...bare, fit: null, intent: null, why: null }))
  // field boundaries count: moving text between two fields is a different lead
  assert.notEqual(webhookIdempotencyKey({ ...LEAD, company: 'Acme', name: 'Co Ada' }), webhookIdempotencyKey({ ...LEAD, company: 'Acme Co', name: 'Ada' }))
})
