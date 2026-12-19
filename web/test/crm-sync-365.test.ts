// #365, the outbound half: a lead dazl pushed before is updated by its stored CRM record id, and a push whose result
// is unknown is looked up before anything is written. Every CRM answer here comes from an injected transport: a small
// in-memory CRM that counts what it was asked. No request leaves the process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { syncLead, CrmPushError, SEARCH_SETTLE_SECONDS, claimPush, reclaimPush, finishClaim, claimState, claimStates, standingText, resolveClaim, type CrmLead, type PriorPush } from '../lib/crm/index.ts'

const lead: CrmLead = { company: 'Synthetic Co', name: 'Pat Example', contact: 'pat@synthetic.example', signal: 's', source_url: 'https://news.example/a' }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

// An in-memory HubSpot: contacts by id, unique by email, read by id or by ?idProperty=email.
function fakeHubSpot(seed: Record<string, Record<string, string>> = {}) {
  const contacts = new Map(Object.entries(seed)), log: string[] = [], patches: unknown[] = []
  let next = 500, lose: 'create' | null = null, down = false
  const f = (async (u: string | URL, init?: RequestInit) => {
    const url = new URL(String(u)), method = init?.method ?? 'GET'
    assert.equal(url.origin, 'https://api.hubapi.com'); assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer synthetic-key')
    const key = decodeURIComponent(url.pathname.replace('/crm/v3/objects/contacts', '').replace(/^\//, ''))
    log.push(`${method} ${key ? (url.searchParams.get('idProperty') ? 'by-email' : 'by-id') : 'create'}`)
    if (down) return json({ message: 'down' }, 503)
    if (method === 'POST') {
      const p = JSON.parse(String(init!.body)).properties
      const dup = [...contacts].find(([, c]) => p.email && c.email?.toLowerCase() === p.email.toLowerCase())
      if (dup) return json({ message: `Contact already exists. Existing ID: ${dup[0]}` }, 409)
      const id = String(next++); contacts.set(id, p)
      if (lose === 'create') { lose = null; throw new TypeError('fetch failed') }
      return json({ id, properties: p }, 201)
    }
    const id = url.searchParams.get('idProperty') === 'email' ? [...contacts].find(([, c]) => c.email?.toLowerCase() === key.toLowerCase())?.[0] : key
    const c = id ? contacts.get(id) : undefined
    if (!c) return json({ message: 'resource not found' }, 404)
    if (method === 'PATCH') { const p = JSON.parse(String(init!.body)).properties; patches.push(p); Object.assign(c, p); return json({ id, properties: c }) }
    return json({ id, properties: c, archived: false })
  }) as typeof fetch
  return { f, contacts, log, patches, creates: () => log.filter(l => l === 'POST create').length, loseNextCreate: () => { lose = 'create' }, setDown: (v: boolean) => { down = v } }
}
const hub = { provider: 'hubspot', key: 'synthetic-key' } as const
const unknownSince = (s: number, id: string | null = null): PriorPush => ({ state: 'unknown', externalId: id, ageSeconds: s })
// created: the record is one this workspace's own push created (the only kind dazl ever writes to)
const done = (id: string | null, created = true, ageSeconds = 9999): PriorPush => ({ state: 'done', externalId: id, ageSeconds, created: created && !!id })
const failure = async (p: Promise<unknown>) => { try { await p } catch (e) { assert.ok(e instanceof CrmPushError, String(e)); return e } throw new Error('expected a CrmPushError') }

test('#365 HubSpot: a create whose response is lost is unknown; the retry finds the contact by email and never creates a second one', async () => {
  const crm = fakeHubSpot(); crm.loseNextCreate()
  const lost = await failure(syncLead(hub, lead, { state: 'none' }, crm.f))
  assert.equal(lost.outcome, 'unknown')
  assert.equal(crm.contacts.size, 1, 'the create did land')
  const r = await syncLead(hub, lead, unknownSince(1), crm.f)
  assert.deepEqual([r.result, r.externalId, r.message], ['already', '500', 'Already in HubSpot (found contact 500)'])
  assert.deepEqual([crm.creates(), crm.contacts.size], [1, 1])
  assert.deepEqual(crm.log.slice(1), ['GET by-email'], 'the retry only looked the contact up')
})

test('#365 HubSpot: an unknown push whose contact is not there is created once, after the lookup', async () => {
  const crm = fakeHubSpot()
  const r = await syncLead(hub, lead, unknownSince(1), crm.f)
  assert.deepEqual([r.result, r.externalId], ['created', '500'])
  assert.deepEqual(crm.log, ['GET by-email', 'POST create', 'GET by-id'])
})

test('#365 an unknown push that cannot be looked up stays unknown and nothing is written', async () => {
  // no email and no record id: nothing to find it by
  const crm = fakeHubSpot()
  let e = await failure(syncLead(hub, { ...lead, contact: null }, unknownSince(9999), crm.f))
  assert.equal(e.outcome, 'unknown'); assert.match(e.message, /no email address dazl could find it by/)
  assert.deepEqual(crm.log, [])
  // the lookup itself fails
  crm.setDown(true)
  e = await failure(syncLead(hub, lead, unknownSince(9999), crm.f))
  assert.equal(e.outcome, 'unknown'); assert.match(e.message, /HubSpot answered the lookup with 503/)
  assert.equal(crm.creates(), 0)
  // the id the CRM named holds someone else: not adopted, not created over
  const other = fakeHubSpot({ '77': { email: 'someone@else.example', company: 'Other Co' } })
  e = await failure(syncLead(hub, { ...lead, contact: null }, unknownSince(9999, '77'), other.f))
  assert.deepEqual([e.outcome, e.externalId, other.creates()], ['unknown', '77', 0])
})

test('#365 HubSpot: a record dazl created gets only the fields that are empty in the CRM; an unchanged one is left alone', async () => {
  const crm = fakeHubSpot({ '41': { email: 'pat@synthetic.example', firstname: 'Pat', lastname: 'Example', company: 'Synthetic Co' } })
  let r = await syncLead(hub, lead, done('41'), crm.f)
  assert.deepEqual([r.result, r.externalId, r.message], ['already', '41', 'Already in HubSpot (contact 41)'])
  assert.deepEqual(crm.log, ['GET by-id'], 'nothing was written')
  // the lead was pushed without an email; one was found since: the same record gets it, and nothing else is sent
  const late = fakeHubSpot({ '41': { firstname: 'Pat', lastname: 'Example', company: 'Synthetic Co' } })
  r = await syncLead(hub, lead, done('41'), late.f)
  assert.deepEqual([r.result, r.externalId, r.message], ['updated', '41', 'Contact updated in HubSpot (contact 41)'])
  assert.deepEqual([late.creates(), late.contacts.size, late.contacts.get('41')!.email], [0, 1, 'pat@synthetic.example'])
  assert.deepEqual(late.patches, [{ email: 'pat@synthetic.example' }], 'only the empty field was sent')
})

// Review of #2388, blocker 2: a push never replaces a value a person put in the CRM.
test('#365 a salesperson corrected the name and email in the CRM: pushing again changes nothing', async () => {
  const edited = { email: 'patricia@corrected.example', firstname: 'Patricia', lastname: 'Example-Hale', company: 'Synthetic Company Ltd' }
  const crm = fakeHubSpot({ '41': { ...edited } })
  const r = await syncLead(hub, lead, done('41'), crm.f)
  assert.deepEqual([r.result, r.externalId], ['already', '41'])
  assert.deepEqual([crm.contacts.get('41'), crm.patches, crm.log], [edited, [], ['GET by-id']])
  const pd = fakePipedrive({ 7: { name: 'Patricia Example-Hale', emails: ['patricia@corrected.example'] } })
  assert.equal((await syncLead(pipe, lead, done('7'), pd.f)).result, 'already')
  assert.deepEqual([pd.people.get(7), pd.log], [{ name: 'Patricia Example-Hale', emails: ['patricia@corrected.example'] }, ['GET by-id']])
})

// Review of #2388, blocker 1: dazl writes only to a record this workspace's own push created.
test('#365 two leads share an inbox address: the second is linked to the first one\'s contact and never renames it', async () => {
  const crm = fakeHubSpot()
  const alice: CrmLead = { ...lead, name: 'Alice Example', contact: 'info@synthetic.example' }
  const bob: CrmLead = { ...lead, name: 'Bob Example', contact: 'info@synthetic.example' }
  const a = await syncLead(hub, alice, { state: 'none' }, crm.f)
  assert.deepEqual([a.result, a.externalId], ['created', '500'])
  const b = await syncLead(hub, bob, { state: 'none' }, crm.f)
  assert.deepEqual([b.result, b.externalId], ['already', '500'], "HubSpot refused a second contact with that email")
  // Bob's claim holds contact 500 but did not create it: "Push again" reads it and writes nothing
  const again = await syncLead(hub, bob, done('500', false), crm.f)
  assert.deepEqual([again.result, again.externalId, again.message], ['already', '500', 'Already in HubSpot (contact 500)'])
  assert.deepEqual([crm.patches, crm.contacts.get('500')!.firstname, crm.creates()], [[], 'Alice', 2])
})

test('#365 a contact a salesperson made by hand is linked when found by email, shown as already there, and never written', async () => {
  const hand = { email: 'pat@synthetic.example', firstname: 'P.', company: 'Synthetic' }
  const crm = fakeHubSpot({ '9': { ...hand } })
  const found = await syncLead(hub, lead, unknownSince(9999), crm.f)
  assert.deepEqual([found.result, found.externalId], ['already', '9'])
  // lastname is empty in the CRM and the lead has one: still not written, because dazl did not create contact 9
  const again = await syncLead(hub, lead, done('9', false), crm.f)
  assert.deepEqual([again.result, crm.patches, crm.contacts.get('9'), crm.creates()], ['already', [], hand, 0])
  const pd = fakePipedrive({ 7: { name: 'P.', emails: [] } })
  assert.equal((await syncLead(pipe, lead, done('7', false), pd.f)).result, 'already')
  assert.deepEqual(pd.log, ['GET by-id'])
})

// Review of #2388, point 3: a stored record that no longer answers by id releases the lead only when a lookup is conclusive.
test('#365 a stored record that is gone: released only when the lookup by email is conclusive; otherwise unknown, and never re-created unasked', async () => {
  // HubSpot: gone by id, and reading by email says there is no such contact: conclusive
  const crm = fakeHubSpot()
  let e = await failure(syncLead(hub, lead, done('41'), crm.f))
  assert.deepEqual([e.outcome, e.keep], ['failed', false]); assert.match(e.message, /no longer has the contact dazl pushed for this lead \(contact 41\)/)
  assert.deepEqual([crm.creates(), crm.log], [0, ['GET by-id', 'GET by-email']])
  // no email to look for: a merged record could not be found, so it is not called gone
  e = await failure(syncLead(hub, { ...lead, contact: null }, done('41'), fakeHubSpot().f))
  assert.deepEqual([e.outcome, e.externalId], ['unknown', '41']); assert.match(e.message, /no email address/)
  // the record merged into another one: the email finds it; it is linked, not written
  const merged = fakeHubSpot({ '90': { email: 'pat@synthetic.example', firstname: 'Pat' } })
  const r = await syncLead(hub, lead, done('41'), merged.f)
  assert.deepEqual([r.result, r.externalId, merged.patches], ['already', '90', []])
  // Pipedrive: person 7 answers 404 and search is down, or shows nothing yet: unknown, the claim is not released
  const pd = fakePipedrive(); pd.setSearchDown(true)
  e = await failure(syncLead(pipe, lead, done('7'), pd.f))
  assert.deepEqual([e.outcome, e.keep, e.externalId, pd.creates()], ['unknown', false, '7', 0])
  pd.setSearchDown(false)
  e = await failure(syncLead(pipe, lead, done('7', true, SEARCH_SETTLE_SECONDS - 1), pd.f))
  assert.deepEqual([e.outcome, e.externalId], ['unknown', '7'])
  e = await failure(syncLead(pipe, lead, done('7', true, SEARCH_SETTLE_SECONDS), pd.f))
  assert.deepEqual([e.outcome, e.keep, pd.creates()], ['failed', false, 0])
  // a record that cannot be checked at all stays as it was
  crm.setDown(true)
  e = await failure(syncLead(hub, lead, done('41'), crm.f))
  assert.deepEqual([e.outcome, e.keep, e.externalId], ['failed', true, '41']); assert.match(e.message, /nothing was changed/)
  // the person said "it is in my CRM" and no id is known: the email finds it; with nothing to find, nothing is created
  const found = fakeHubSpot({ '9': { email: 'PAT@synthetic.example', firstname: 'Pat', lastname: 'Example', company: 'Synthetic Co' } })
  assert.deepEqual((({ result, externalId }) => [result, externalId])(await syncLead(hub, lead, done(null), found.f)), ['already', '9'])
  const none = fakeHubSpot()
  assert.deepEqual((({ result, externalId }) => [result, externalId])(await syncLead(hub, lead, done(null), none.f)), ['already', null])
  assert.equal(none.creates(), 0)
})

test('#365 a refusal carries the CRM\'s own reason', async () => {
  const f = (async () => json({ status: 'error', message: 'Property values were not valid: email', category: 'VALIDATION_ERROR' }, 400)) as typeof fetch
  const e = await failure(syncLead(hub, lead, { state: 'none' }, f))
  assert.deepEqual([e.outcome, e.message], ['failed', 'HubSpot 400: Property values were not valid: email'])
  const p = (async () => json({ success: false, error: 'Name must be given.', error_info: 'Please check developers.pipedrive.com' }, 400)) as typeof fetch
  assert.equal((await failure(syncLead({ provider: 'pipedrive', key: 'synthetic-key' }, lead, { state: 'none' }, p))).message, 'Pipedrive 400: Name must be given. Please check developers.pipedrive.com')
})

// An in-memory Pipedrive: persons by id, any number with one email, found by email through search.
function fakePipedrive(seed: Record<number, { name: string; emails: string[]; active?: boolean }> = {}) {
  const people = new Map(Object.entries(seed).map(([k, v]) => [Number(k), v])), log: string[] = []
  let next = 70, indexed = true, searchDown = false
  const show = (id: number) => { const p = people.get(id)!; return { id, name: p.name, active_flag: p.active !== false, email: p.emails.map((value, i) => ({ value, primary: i === 0, label: 'work' })) } }
  const f = (async (u: string | URL, init?: RequestInit) => {
    const url = new URL(String(u)), method = init?.method ?? 'GET'
    assert.equal(url.origin, 'https://api.pipedrive.com'); assert.equal(url.searchParams.get('api_token'), 'synthetic-key')
    const tail = url.pathname.replace('/v1/persons', '').replace(/^\//, '')
    log.push(`${method} ${tail === 'search' ? 'search' : tail ? 'by-id' : 'create'}`)
    if (tail === 'search') {
      if (searchDown) return json({ success: false, error: 'unavailable' }, 503)
      assert.deepEqual([url.searchParams.get('fields'), url.searchParams.get('exact_match')], ['email', 'true'])
      const term = url.searchParams.get('term')!.toLowerCase()
      const items = indexed ? [...people].filter(([, p]) => p.active !== false && p.emails.some(e => e.toLowerCase() === term)).map(([id]) => ({ result_score: 1, item: { id, type: 'person' } })) : []
      return json({ success: true, data: { items } })
    }
    if (method === 'POST') { const b = JSON.parse(String(init!.body)); const id = next++; people.set(id, { name: b.name, emails: b.email ? [b.email] : [] }); return json({ success: true, data: show(id) }, 201) }
    const id = Number(tail)
    if (!people.has(id)) return json({ success: false, error: 'Person not found' }, 404)
    if (method === 'PUT') {
      const b = JSON.parse(String(init!.body)), p = people.get(id)!
      if (b.name) p.name = b.name; if (b.email) p.emails = (b.email as { value: string }[]).map(e => e.value)
    }
    return json({ success: true, data: show(id) })
  }) as typeof fetch
  return { f, people, log, creates: () => log.filter(l => l === 'POST create').length, setIndexed: (v: boolean) => { indexed = v }, setSearchDown: (v: boolean) => { searchDown = v } }
}
const pipe = { provider: 'pipedrive', key: 'synthetic-key' } as const

test('#365 Pipedrive: an unknown push is looked up by email; "not found" counts only once the search has had time to show it', async () => {
  const crm = fakePipedrive({ 7: { name: 'Pat Example', emails: ['pat@synthetic.example'] } })
  let r = await syncLead(pipe, lead, unknownSince(1), crm.f)
  assert.deepEqual([r.result, r.externalId, crm.creates()], ['already', '7', 0])
  // the person exists but search does not show it yet: a fresh unknown push is not created again
  crm.setIndexed(false)
  const e = await failure(syncLead(pipe, lead, unknownSince(SEARCH_SETTLE_SECONDS - 1), crm.f))
  assert.equal(e.outcome, 'unknown'); assert.match(e.message, /does not show this person yet/)
  assert.deepEqual([crm.creates(), crm.people.size], [0, 1])
  // settled and still not there: created once
  const empty = fakePipedrive()
  r = await syncLead(pipe, lead, unknownSince(SEARCH_SETTLE_SECONDS), empty.f)
  assert.deepEqual([r.result, r.externalId, empty.creates()], ['created', '70', 1])
  // two people already hold the email: dazl does not pick one, and does not add a third
  const two = fakePipedrive({ 1: { name: 'Pat Example', emails: ['pat@synthetic.example'] }, 2: { name: 'Pat Example', emails: ['pat@synthetic.example'] } })
  assert.match((await failure(syncLead(pipe, lead, unknownSince(9999), two.f))).message, /more than one person with this email/)
  assert.equal(two.creates(), 0)
})

test('#365 Pipedrive: a person dazl created gets the lead\'s email only when it has none; its name is never rewritten', async () => {
  const crm = fakePipedrive({ 7: { name: 'Pat E.', emails: [] } })
  const r = await syncLead(pipe, lead, done('7'), crm.f)
  assert.deepEqual([r.result, r.externalId, r.message], ['updated', '7', 'Person updated in Pipedrive (person 7)'])
  assert.deepEqual(crm.people.get(7), { name: 'Pat E.', emails: ['pat@synthetic.example'] })
  assert.deepEqual([crm.creates(), crm.log.join()], [0, 'GET by-id,PUT by-id'])
  assert.equal((await syncLead(pipe, lead, done('7'), crm.f)).result, 'already')
  // a person who has another address keeps it, and nothing is written
  const other = fakePipedrive({ 7: { name: 'Pat E.', emails: ['pat.personal@mail.example'] } })
  assert.equal((await syncLead(pipe, lead, done('7'), other.f)).result, 'already')
  assert.deepEqual([other.people.get(7), other.log], [{ name: 'Pat E.', emails: ['pat.personal@mail.example'] }, ['GET by-id']])
})

// ---- the claim: one request at a time, the record id kept, the result recorded per lead ----
const store = () => { const db = new Database(':memory:'); migrateAllSqlite(db); return db }

test('#365 two tabs pushing a lead the CRM already has: one takes it, the other is told it is in progress; the id survives', () => {
  const db = store()
  const first = claimPush(db, 'A', 'hubspot', 'lead-1', 1000) as { attemptId: string }
  assert.ok(finishClaim(db, 'A', 'hubspot', 'lead-1', first.attemptId, 'ok', '41', 1001, { result: 'created' }))
  assert.deepEqual(claimPush(db, 'A', 'hubspot', 'lead-1', 1002), { blocked: 'done', externalId: '41' })
  const tab1 = reclaimPush(db, 'A', 'hubspot', 'lead-1', 1010)
  const tab2 = reclaimPush(db, 'A', 'hubspot', 'lead-1', 1010)
  assert.deepEqual([tab1?.prior, tab1?.priorStatus, tab1?.externalId, tab1?.created, tab1?.ageSeconds, tab2], ['done', 'ok', '41', true, 9, null])
  assert.equal(claimState(db, 'A', 'hubspot', 'lead-1', 1011).state, 'in_progress')
  // the tab that holds it records the update; a tab that died instead leaves it unknown, with the id to look up
  assert.ok(finishClaim(db, 'A', 'hubspot', 'lead-1', tab1!.attemptId, 'ok', '41', 1012, { result: 'updated' }))
  assert.deepEqual(claimState(db, 'A', 'hubspot', 'lead-1', 1013), { state: 'done', externalId: '41', result: 'updated', reason: null, at: 1012 })
  const died = reclaimPush(db, 'A', 'hubspot', 'lead-1', 2000)!
  assert.equal(reclaimPush(db, 'A', 'hubspot', 'lead-1', 2000 + 299), null, 'still held')
  const next = reclaimPush(db, 'A', 'hubspot', 'lead-1', 2000 + 300)
  assert.deepEqual([next?.prior, next?.externalId, next?.created], ['unknown', '41', true], 'an update does not forget who created the record')
  assert.equal(finishClaim(db, 'A', 'hubspot', 'lead-1', died.attemptId, 'ok', '41', 2301, { result: 'updated' }), false, 'the dead tab can no longer finish')
  // a lead never pushed, or one whose push failed, has nothing to take over; another tenant and another CRM see nothing
  assert.equal(reclaimPush(db, 'A', 'hubspot', 'lead-2', 1000), null)
  assert.equal(reclaimPush(db, 'B', 'hubspot', 'lead-1', 3000), null)
  assert.equal(reclaimPush(db, 'A', 'pipedrive', 'lead-1', 3000), null)
})

test('#365 the result of each push is recorded per lead and worded for the card; only the tenant\'s own leads are read', () => {
  const db = store()
  const put = (tenant: string, leadId: string, status: 'ok' | 'failed' | 'uncertain', id: string | null, record: Parameters<typeof finishClaim>[8]) => {
    const c = claimPush(db, tenant, 'hubspot', leadId, 1000) as { attemptId: string }
    assert.ok(finishClaim(db, tenant, 'hubspot', leadId, c.attemptId, status, id, 1001, record))
  }
  put('A', 'created', 'ok', '1', { result: 'created' })
  put('A', 'updated', 'ok', '2', { result: 'updated' })
  put('A', 'already', 'ok', '3', { result: 'already' })
  put('A', 'failed', 'failed', null, { result: 'failed', reason: 'HubSpot 400: Property values were not valid: email' })
  put('A', 'unknown', 'uncertain', null, { result: 'unknown', reason: 'HubSpot did not answer; the contact may or may not have been created' })
  put('A', 'kept', 'ok', '4', { result: 'failed', reason: 'HubSpot did not update contact 4: HubSpot 409: Conflict. Nothing else was created.' })
  put('B', 'created', 'ok', '900', { result: 'created' })
  claimPush(db, 'A', 'hubspot', 'pushing', 1000)
  const all = claimStates(db, 'A', 'hubspot', ['created', 'updated', 'already', 'failed', 'unknown', 'kept', 'pushing', 'never'], 1002)
  assert.deepEqual(Object.fromEntries(Object.entries(all).map(([k, s]) => [k, standingText('hubspot', s)])), {
    created: 'Created in HubSpot (record 1)',
    updated: 'Updated in HubSpot (record 2)',
    already: 'Already in HubSpot (record 3)',
    failed: 'Not pushed: HubSpot 400: Property values were not valid: email',
    unknown: 'Result unknown, check your CRM. HubSpot did not answer; the contact may or may not have been created',
    kept: 'In HubSpot (record 4). HubSpot did not update contact 4: HubSpot 409: Conflict. Nothing else was created.',
    pushing: 'Being pushed right now.',
  })
  assert.deepEqual(all.created, claimState(db, 'A', 'hubspot', 'created', 1002))
  // tenant B asking for the same lead ids gets only its own row
  assert.deepEqual(Object.keys(claimStates(db, 'B', 'hubspot', ['created', 'updated', 'failed'], 1002)), ['created'])
  assert.equal(claimStates(db, 'B', 'hubspot', ['created'], 1002).created.externalId, '900')
  assert.deepEqual(claimStates(db, 'A', 'pipedrive', ['created'], 1002), {})
  // "It is in my CRM" is recorded as already there; "It is not there" clears the line
  assert.ok(resolveClaim(db, 'A', 'hubspot', 'unknown', true, 1003))
  assert.equal(standingText('hubspot', claimState(db, 'A', 'hubspot', 'unknown', 1004)), 'Already in HubSpot')
})

test('#365 a claim remembers whether this workspace\'s push created its record: only then may it be written', () => {
  const db = store()
  const finish = (leadId: string, status: 'ok' | 'failed', id: string | null, result: 'created' | 'already' | 'failed', now: number) => {
    const c = claimPush(db, 'A', 'hubspot', leadId, now) as { attemptId: string }
    assert.ok(c.attemptId, 'claimed'); assert.ok(finishClaim(db, 'A', 'hubspot', leadId, c.attemptId, status, id, now, { result }))
  }
  finish('made', 'ok', '500', 'created', 1000)
  finish('linked', 'ok', '500', 'already', 1000) // the CRM already had it (a shared address, a hand-made contact)
  assert.equal(reclaimPush(db, 'A', 'hubspot', 'made', 1010)?.created, true)
  assert.equal(reclaimPush(db, 'A', 'hubspot', 'linked', 1010)?.created, false)
  // a claim written before results were recorded says nothing about who created its record: never written
  db.prepare("INSERT INTO crm_push_claims (tenant_id, destination, lead_id, status, external_id, attempt_id, claimed_at, updated_at) VALUES ('A', 'hubspot', 'old', 'ok', '7', 'x', 900, 900)").run()
  assert.equal(reclaimPush(db, 'A', 'hubspot', 'old', 1010)?.created, false)
  // the created record was merged away and the lead is now linked to another one: that one is not dazl's
  const made = reclaimPush(db, 'A', 'hubspot', 'made', 2000)! // the take-over at 1010 was never finished: stale by now
  assert.ok(finishClaim(db, 'A', 'hubspot', 'made', made.attemptId, 'ok', '90', 2001, { result: 'already' }))
  assert.equal(reclaimPush(db, 'A', 'hubspot', 'made', 2010)?.created, false)
  // a push that failed and is made again starts clean
  finish('retry', 'ok', '1', 'created', 1000)
  const r = reclaimPush(db, 'A', 'hubspot', 'retry', 1010)!
  assert.ok(finishClaim(db, 'A', 'hubspot', 'retry', r.attemptId, 'failed', null, 1011, { result: 'failed', reason: 'gone' }))
  finish('retry', 'ok', '2', 'already', 1020)
  assert.equal(reclaimPush(db, 'A', 'hubspot', 'retry', 1030)?.created, false)
})

// New HubSpot accounts offer service keys, not private apps; both are the same Bearer token.
test('#365 the Settings form asks for a "HubSpot access token" and says how to make one, with the scopes it needs', () => {
  const panel = readFileSync(new URL('../app/app/settings/crm-panel.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(panel, /Private app access token/)
  assert.match(panel, /aria-label=\{provider === 'hubspot' \? 'HubSpot access token'/)
  assert.match(panel, /Settings &gt; Development &gt; Keys &gt; Service Keys \(on older accounts, a private app\)/)
  for (const scope of ['crm.objects.contacts.read', 'crm.objects.contacts.write', 'crm.objects.companies.read', 'crm.objects.companies.write']) assert.ok(panel.includes(scope), scope)
})
