import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cleanSkipKinds, skipKinds, SKIP_KINDS_MAX } from '../lib/search/skip-kinds.ts'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('the seller\'s "don\'t approach" text is kept as typed, within its limit, and split the way a person writes a list', () => {
  assert.equal(SKIP_KINDS_MAX, 600)
  assert.equal(cleanSkipKinds('  Fixture shops,\n  fixture halls  '), 'Fixture shops, fixture halls')
  assert.equal(cleanSkipKinds('   '), null); assert.equal(cleanSkipKinds(null), null)
  assert.equal(cleanSkipKinds('x'.repeat(601)), undefined, 'too long is refused, never cut')
  assert.equal(cleanSkipKinds(7), undefined)
  assert.deepEqual(skipKinds('Fixture shops, fixture halls; Fixture Shops\nwidget makers and gadget sellers.'), ['Fixture shops', 'fixture halls', 'widget makers', 'gadget sellers'])
  assert.deepEqual(skipKinds(null), []); assert.deepEqual(skipKinds(''), [])
  assert.equal(skipKinds(Array.from({ length: 40 }, (_, i) => 'kind ' + i).join(', ')).length, 24)
})

test('a search carries the seller\'s kinds first and whole, then the plan\'s', async () => {
  const { rivalKinds } = await import('../lib/search/hermes-search.ts')
  assert.deepEqual(rivalKinds(['fixture halls', 'widget makers'], ['Widget Makers', 'gadget sellers', ' ']), ['fixture halls', 'widget makers', 'gadget sellers'])
  const many = Array.from({ length: 24 }, (_, i) => 'seller kind ' + i)
  assert.deepEqual(rivalKinds(many, ['planned kind']).slice(0, 24), many, 'the seller\'s kinds are never dropped for room')
  assert.deepEqual(rivalKinds([], ['a kind', 'b kind']), ['a kind', 'b kind'])
})

test('the list has its own field, column and place in the search; the offer line is untouched', () => {
  const panel = read('../app/app/settings/sells-panel.tsx'), route = read('../app/api/settings/profile/route.ts')
  assert.match(panel, /id="settings-skip"[^>]*maxLength=\{600\}/); assert.match(panel, /\{skip\.length\} \/ 600/)
  assert.match(panel, /id="settings-sells"[^>]*maxLength=\{150\}/, 'the offer line keeps its own limit')
  assert.match(route, /'skip_kinds' in body/); assert.match(route, /under 600 characters/)
  assert.match(read('../lib/db/sqlite-store.ts'), /ALTER TABLE users ADD COLUMN skip_kinds TEXT/)
  assert.match(read('../lib/db/migrations/pg/0082_users_skip_kinds.sql'), /ALTER TABLE users ADD COLUMN skip_kinds TEXT;/)
  assert.match(read('../lib/scan/runner.ts'), /skip: await sellerSkipKinds\(scanDb, job\.user_id\)/)
  const search = read('../lib/search/hermes-search.ts')
  assert.match(search, /NOT BUYERS, DO NOT APPROACH \(the seller says so\): /); assert.match(search, /rival_types: rivalKinds\(skip,strings\(p\.rival_types\)\)/)
})
