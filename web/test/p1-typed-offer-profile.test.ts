import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { buyersFromPlan, saveSearchBuyers, saveTypedOffer } from '../lib/scan/typed-offer.ts'

const store = (cur: { sells: string; website: string }) => {
  const writes: [string, string][] = []
  return { writes, read: async () => cur, write: async (_d: unknown, _t: string, sells: string, website: string) => { writes.push([sells, website]) } }
}

test('a new "What you sell" typed with a search replaces the old profile line and keeps the website', async () => {
  const s = store({ sells: 'a B2B sales-automation SaaS to small marketing agencies', website: 'https://old.example' })
  assert.equal(await saveTypedOffer(null as never, 't', '  Wholesale bread and pastries\n for offices  ', s as never), true)
  assert.deepEqual(s.writes, [['Wholesale bread and pastries for offices', 'https://old.example']])
})

test('the same line is not rewritten, a too-short one is never saved, a long one is cut to the profile limit', async () => {
  const same = store({ sells: 'Wholesale bread', website: '' })
  assert.equal(await saveTypedOffer(null as never, 't', 'Wholesale bread', same as never), false)
  assert.equal(await saveTypedOffer(null as never, 't', 'ab', same as never), false)
  assert.deepEqual(same.writes, [])
  const long = store({ sells: '', website: '' })
  await saveTypedOffer(null as never, 't', 'x'.repeat(400), long as never)
  assert.equal(long.writes[0][0].length, 150)
})

test('the search route saves the typed offer after the search is admitted, only for someone allowed to edit the profile', () => {
  const route = fs.readFileSync(new URL('../app/api/scan/route.ts', import.meta.url), 'utf8')
  const admitted = route.indexOf('launched = admission.value'), saved = route.indexOf('saveTypedOffer(await getDb()')
  assert.ok(admitted > 0 && saved > admitted)
  assert.match(route, /!isHistoricalSearch\(req\) && offerSupplied && offer && !denied\(user, 'configure'\)\) await saveTypedOffer/)
})

const plan = { buyer_types: ['Corporate office (20+ staff)', 'Event planning company', 'Wedding and event venue', 'School'], buyer_contacts: ['Office manager', 'Event coordinator'], location: 'Oakville, Ontario, Canada' }

test('"Who buys" is rebuilt from the search plan for what the business sells', () => {
  const b = buyersFromPlan(plan)!
  assert.equal(b.summary, 'Corporate office (20+ staff); Event planning company; Wedding and event venue; School')
  assert.deepEqual(b.who, ['Office manager', 'Event coordinator'])
  assert.deepEqual(b.industries, plan.buyer_types)
  assert.deepEqual(b.where, ['Oakville, Ontario, Canada'])
  assert.doesNotMatch(JSON.stringify(b), /B2B|outbound sales|Founder/)
  assert.equal(buyersFromPlan({ buyer_types: [], buyer_contacts: ['x'], location: '' }), null, 'no buyer types: the old profile is left alone')
})

test('the profile buyers are replaced only when the search sells the profile\'s own line', async () => {
  const writes: (string | null)[] = []
  const store = (sells: string) => ({ read: async () => ({ sells, website: '' }), write: async (_d: unknown, _t: string, json: string | null) => { writes.push(json) } })
  assert.equal(await saveSearchBuyers(null as never, 't', 'Wholesale bread and pastries', plan, store('Wholesale bread and pastries') as never), true)
  assert.match(writes[0]!, /Corporate office/)
  assert.equal(await saveSearchBuyers(null as never, 't', 'Managed IT support', plan, store('Wholesale bread and pastries') as never), false, 'another offer never rewrites the profile')
  assert.equal(await saveSearchBuyers(null as never, 't', null, plan, store('Wholesale bread and pastries') as never), false)
  assert.equal(writes.length, 1)
})

test('the search hands its plan to the profile and a failed save never fails the search', () => {
  const search = fs.readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8'), runner = fs.readFileSync(new URL('../lib/scan/runner.ts', import.meta.url), 'utf8')
  assert.match(search, /try\{await deps\.onPlan\?\.\(\{buyer_types:plan\.buyer_types,buyer_contacts:plan\.buyer_contacts,location:plan\.location\}\)\}catch/)
  assert.match(runner, /onPlan: async plan=>\{ await saveSearchBuyers\(/)
})
