import test from 'node:test'
import assert from 'node:assert/strict'
import { firstSearchBrief, welcomeQuery, welcomeBuyer, savedWelcomeBuyer } from '../lib/welcome.ts'
import { resolveSearchMarket } from '../lib/scan/search-market.ts'
import { requestConditions } from '../lib/discover/conditions.ts'
import { placeIn } from '../lib/sources/jobboards.ts'
import { rolesIn } from '../lib/search/people-first.ts'
import { budgetedIcp, icpLoss, normalizeIcp } from '../lib/scan/icp.ts'
import { requestTarget } from '../lib/scan/request-target.ts'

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

test('edited audiences preserve every character beyond the saved summary, including the final exclusion', () => {
  const tail = ' in Spain. Skip: franchise owners'
  const edited = 'Independent hotels '.repeat(32).slice(0, 600 - tail.length) + tail
  const pasted = '  ' + edited.replace('hotels ', 'hotels\n\t') + ' '
  const expected = welcomeBuyer(read, pasted)
  assert.equal(edited.length, 600)
  assert.equal(firstSearchBrief(read, pasted), edited)
  assert.deepEqual(expected, { summary: edited.slice(0, 300).trimEnd(), request: edited })
  assert.deepEqual(icpLoss(expected), [])
  // The profile writer normalizes on both write and read. Scan admission also applies the storage budget.
  const written = normalizeIcp(expected)!
  const stored = normalizeIcp(JSON.parse(JSON.stringify(written)))!
  assert.ok(savedWelcomeBuyer(stored, expected))
  assert.equal(stored.request, edited)
  assert.ok(budgetedIcp(stored).ok)
  assert.equal(requestTarget(edited, stored, true)?.request, edited)
  assert.ok(!savedWelcomeBuyer({ ...stored, request: undefined }, expected))
  assert.ok(!savedWelcomeBuyer({ ...stored, request: edited.slice(0, 599) }, expected))
  assert.ok(!savedWelcomeBuyer({ ...stored, request: edited.replace('owners', 'brands') }, expected))
  assert.equal(firstSearchBrief(read, edited + '!'), null)
})

test('a new audience never inherits the request from a prior edit', () => {
  const prefix = 'x'.repeat(299)
  const long = welcomeBuyer(read, prefix + ' y')
  assert.deepEqual(long, { summary: prefix, request: prefix + ' y' }, 'a space ends the summary at character 300')
  const short = welcomeBuyer(read, prefix + 'z')
  assert.deepEqual(short, { summary: prefix + 'z' })
  for (const buyer of [short, welcomeBuyer(read, query)]) {
    const saved = normalizeIcp(buyer)!
    assert.ok(savedWelcomeBuyer(saved, buyer))
    assert.ok(!savedWelcomeBuyer({ ...saved, request: long.request }, buyer))
  }
  assert.equal(requestTarget('Publishers in Lisbon', normalizeIcp(long), false)?.request, undefined)
})

test('an edited audience opts in to signs and exclusions independently, in both the saved target and the brief', () => {
  const edited = 'Local museums in Lisbon'
  for (const signals of [true, false]) for (const exclude of [true, false]) {
    const keep = { signals, exclude }
    const buyer = welcomeBuyer(read, edited, keep)
    assert.deepEqual(buyer, { summary: edited, ...(signals ? { signals: read.signals } : {}), ...(exclude ? { exclude: read.exclude } : {}) })
    const expected = edited + (signals ? '. Signs to look for: New bookings' : '') + (exclude ? '. Skip: ' + read.exclude.join('; ') : '')
    assert.equal(firstSearchBrief(read, edited, keep), expected)
    const stored = normalizeIcp(buyer)!
    assert.ok(savedWelcomeBuyer(stored, buyer))
    assert.ok(!savedWelcomeBuyer({ ...stored, signals: signals ? [] : read.signals }, buyer))
    assert.ok(!savedWelcomeBuyer({ ...stored, exclude: exclude ? read.exclude.slice(0, 1) : read.exclude }, buyer))
    assert.ok(!savedWelcomeBuyer({ ...stored, who: read.who }, buyer))
    assert.deepEqual(welcomeBuyer(read, '  ' + query + '\n', keep), welcomeBuyer(read, query))
    assert.equal(firstSearchBrief(read, query, keep), brief)
  }
})

test('retained rules never truncate a long edit or silently disappear to fit the first search', () => {
  const keep = { signals: false, exclude: true }
  const suffix = '. Skip: ' + read.exclude.join('; ')
  const edit = 'x'.repeat(600 - suffix.length)
  const buyer = welcomeBuyer(read, edit, keep)
  assert.deepEqual(buyer, { summary: edit.slice(0, 300), request: edit, exclude: read.exclude })
  assert.ok(savedWelcomeBuyer(normalizeIcp(buyer), buyer))
  assert.equal(firstSearchBrief(read, edit, keep), edit + suffix)
  assert.equal(firstSearchBrief(read, edit + 'y', keep), null)
  assert.equal(firstSearchBrief(read, edit, { ...keep, signals: true }), null)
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
