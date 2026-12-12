import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { saveTypedOffer } from '../lib/scan/typed-offer.ts'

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
  assert.match(route, /offerSupplied && offer && !denied\(user, 'configure'\)\) await saveTypedOffer/)
})
