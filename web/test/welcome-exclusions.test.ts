import test from 'node:test'
import assert from 'node:assert/strict'
import { firstSearchBrief, welcomeQuery, welcomeBuyer, savedWelcomeBuyer } from '../lib/welcome.ts'
import { resolveSearchMarket } from '../lib/scan/search-market.ts'
import { requestConditions } from '../lib/discover/conditions.ts'
import { placeIn } from '../lib/sources/jobboards.ts'
import { rolesIn } from '../lib/search/people-first.ts'

const read = { sells:'Group travel', source:'', summary:'Independent tour companies', who:['Independent tour companies'], where:[], industries:[], sizes:[], signals:['New bookings'], exclude:['Franchises', 'firms in Canada', 'founders in Toronto', 'firms with 10 employees'] }
const query = welcomeQuery(read)!
const brief = firstSearchBrief(read, query)!

test('a region under Skip never selects a market or overrides a real target', () => {
  assert.equal(resolveSearchMarket(brief, null, {country:'PT'}).country, 'PT')
  assert.equal(resolveSearchMarket(brief).country, null)
  const located = {...read, where:['Spain']}
  assert.equal(resolveSearchMarket(firstSearchBrief(located, welcomeQuery(located)!)!).country, 'ES')
  assert.equal(resolveSearchMarket(firstSearchBrief(read,'Restaurants in Canada')!).country, 'CA')
})
test('the second and later exclusions are not conditions the evidence has to prove', () => {
  assert.deepEqual(requestConditions(brief), ['independent'])
  assert.deepEqual(requestConditions('Independent firms in Canada with 10 employees'), ['independent','in Canada','10 employees'])
})
test('exclusions do not select a city or start a people search', () => {
  assert.equal(placeIn(brief), null)
  assert.ok(placeIn('Companies in Toronto'))
})
test('a role appearing only in exclusions must not trigger people-first discovery', () => {
  assert.deepEqual(rolesIn(brief), [])
  assert.ok(rolesIn('Founders in Toronto').length)
})
test('the model and reviewed profile keep all exclusions, and correcting the audience drops them', () => {
  const buyer=welcomeBuyer(read,query)
  assert.ok('exclude' in buyer)
  assert.deepEqual(buyer.exclude,read.exclude)
  assert.ok(savedWelcomeBuyer(buyer,buyer))
  for(const key of ['exclude','signals','who']) assert.ok(!savedWelcomeBuyer({...buyer,[key]:[]},buyer))
  const edited = welcomeBuyer(read,'Tour companies in Porto')
  assert.ok(savedWelcomeBuyer({...edited,who:[],exclude:[]},edited))
  assert.ok(!savedWelcomeBuyer({...edited,exclude:read.exclude},edited))
  assert.ok(brief.endsWith('. Skip: '+read.exclude.join('; ')))
  assert.equal(firstSearchBrief(read,'Independent tours in Toronto'),'Independent tours in Toronto')
})

test('#2257 edited exclusions stay out of board, people and evidence targeting', () => {
  const edited = firstSearchBrief(read, 'Companies in Germany excluding founders in Toronto')!
  assert.equal(edited, 'Companies in Germany excluding founders in Toronto')
  assert.deepEqual(rolesIn(edited), [])
  assert.notEqual(placeIn(edited)?.name, 'Toronto')
  assert.deepEqual(requestConditions(edited), ['in Germany'])
  assert.deepEqual(requestConditions('Firmen in Deutschland aber nicht in Kanada'), ['in Deutschland'])
  assert.deepEqual(requestConditions('Firmen in Deutschland ohne Firmen in Kanada'), ['in Deutschland'])
  assert.deepEqual(rolesIn('Founders in Toronto excluding franchises'), ['Founder'])
})

test('#2257 evidence checks receive requested markets together in the original language', () => {
  assert.deepEqual(requestConditions('Cliniques en Allemagne sauf Canada'), ['en Allemagne'])
  assert.deepEqual(requestConditions('Empresas en España y Portugal excepto Canadá'), ['en España y Portugal'])
  assert.deepEqual(requestConditions('Firmen in Deutschland und Österreich aber nicht in Kanada'), ['in Deutschland und Österreich'])
  assert.deepEqual(requestConditions('Cliniques en France ou en Belgique mais pas au Canada'), ['en France ou en Belgique'])
  assert.deepEqual(requestConditions('Recrutement en Septembre'), [])
})
