import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { firstName, readFailure, SIZE_BANDS, startingPicks, welcomeBuyer, welcomeCards, welcomeQuery, welcomeRead } from '../lib/welcome.ts'

const body = { sells: 'Wholesale bread and pastries for offices', source: 'https://crumb.example/', icp: { summary: 'Crumb sells to offices, venues and schools that order baked goods for staff and events.', who: ['Office managers', 'Event planners', 'Office managers'], industries: [], sizes: [], where: ['Oakville, Ontario'], signals: ['Hosting a staff event', 'Opening a new office'], exclude: ['Other bakeries'] } }
const code = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

test('the site read becomes something to confirm only when it wrote what the business sells and who buys', () => {
  const read = welcomeRead(body)!
  assert.equal(read.sells, 'Wholesale bread and pastries for offices')
  assert.deepEqual(read.who, ['Office managers', 'Event planners'], 'a repeated answer is asked once')
  assert.equal(welcomeRead({ ...body, sells: '' }), null)
  assert.equal(welcomeRead({ ...body, icp: { ...body.icp, summary: ' ' } }), null)
  assert.equal(welcomeRead({ facts: [{ kind: 'title', text: 'Crumb' }] }), null, 'a title alone is not a profile')
  assert.equal(welcomeRead(null), null)
})

test('each card ticks only what the site said; who and where are always asked, an empty confirmation is left out', () => {
  const cards = welcomeCards(welcomeRead(body)!)
  assert.deepEqual(cards.map(c => c.id), ['who', 'where', 'sizes', 'signals'], 'no industries card: the site named none')
  assert.deepEqual(cards[0].ticked, ['Office managers', 'Event planners'])
  assert.deepEqual(cards[2].options, SIZE_BANDS); assert.deepEqual(cards[2].ticked, [], 'no size is ticked that the site did not give')
  const bare = welcomeCards(welcomeRead({ ...body, icp: { summary: body.icp.summary } })!)
  assert.deepEqual(bare.map(c => [c.id, c.required, c.ticked.length]), [['who', true, 0], ['where', true, 0], ['sizes', false, 0]])
  assert.deepEqual(startingPicks(cards), { who: ['Office managers', 'Event planners'], where: ['Oakville, Ontario'], industries: [], sizes: [], signals: ['Hosting a staff event', 'Opening a new office'] })
})

test('the search sentence is the person\'s own ticks, and there is none until who and where are answered', () => {
  const picks = { who: ['Office managers', 'Event planners'], where: ['Oakville, Ontario'], industries: ['Real estate', 'Schools'], sizes: ['11-50 employees'], signals: ['Hosting a staff event'] }
  assert.equal(welcomeQuery(picks), 'Office managers and Event planners in Real estate and Schools, 11-50 employees, Oakville, Ontario')
  assert.equal(welcomeQuery({ ...picks, industries: [], sizes: [] }), 'Office managers and Event planners, Oakville, Ontario')
  assert.equal(welcomeQuery({ ...picks, where: [] }), null); assert.equal(welcomeQuery({ ...picks, who: [] }), null)
  assert.ok(welcomeQuery({ ...picks, who: Array.from({ length: 4 }, (_, i) => 'x'.repeat(190) + i) })!.length <= 600)
  assert.deepEqual(welcomeBuyer(welcomeRead(body)!, picks), { summary: body.icp.summary, who: picks.who, industries: picks.industries, sizes: picks.sizes, where: picks.where, signals: picks.signals, exclude: ['Other bakeries'] })
})

test('the greeting uses the account\'s own first name or none; a failed read says why in plain words', () => {
  assert.equal(firstName('Gagan Arora'), 'Gagan'); assert.equal(firstName('  anne-marie  o\'neil'), 'anne-marie')
  for (const none of ['', null, 'testdazl681@gmail.com', '12345', 'x'.repeat(40)]) assert.equal(firstName(none), '')
  assert.match(readFailure(422, { error: 'js_only' }), /Describe what you sell instead/)
  assert.match(readFailure(429, {}), /several times in the last hour/)
  assert.equal(readFailure(503, { error: 'spend_unavailable', message: 'Your spend budget could not be checked just now.' }), 'Your spend budget could not be checked just now.')
  assert.doesNotMatch(readFailure(502, { error: 'provider_failed' }), /provider_failed|502/)
})

test('the page: one field first, one card at a time, saves the profile then starts the search; Home sends a new account there', () => {
  const page = code('app/app/welcome/welcome-client.tsx')
  assert.match(page, /fetch\('\/api\/scan\/icp-from-url', \{ method: 'POST'/)
  assert.match(page, /fetch\('\/api\/settings\/profile', \{ method: 'POST'[^\n]*buyer: welcomeBuyer\(\{ \.\.\.r, summary: r\.summary \|\| query \}, p\)/)
  assert.match(page, /const save = await saveAnswers\(r, p, query\)\n\s+if \(!save\.ok\) return \{ failed:/, 'a search is never started on answers that were not saved')
  assert.match(page, /fetch\('\/api\/scan', \{ method: 'POST'[^\n]*JSON\.stringify\(\{ offer: sells, query \}\)/)
  assert.ok(page.indexOf("'/api/settings/profile'") < page.indexOf("fetch('/api/scan', {"), 'the profile is saved before the search starts')
  assert.equal((page.match(/className="btn-primary/g) ?? []).length, 1, 'one primary button, whatever the step')
  for (const banned of ['95% fit', '% fit', 'console.log']) assert.equal(page.includes(banned), false, banned)
  // a first search the free allowance refuses shows the allowance's own notice and control, never a dead end
  assert.match(page, /refused\?\.notice === 'trial' && step === 'cards' && <div[^\n]*<TrialRefusalNotice reason=\{refused\.reason\}/)
  const box = code('app/app/leads/app-search-start.tsx')
  assert.match(box, /if \(needsOffer && sendToSetup && !skippedWelcome\(\)\) open\(WELCOME_HREF\)/)
  // Home sends a new account to the setup; Leads (results, and its box where the home page site is not in front) never
  // bounces away from itself (the release-gate auth smoke caught /app/leads landing on /app/welcome).
  assert.match(code('app/app/home-search.tsx'), /<AppSearchStart [^\n]*\bsendToSetup \/>/)
  assert.doesNotMatch(code('app/app/leads/leads-client.tsx'), /sendToSetup/)
  assert.match(code('app/api/auth/email/route.ts'), /\{ \.\.\.status, name: await accountName\(db, user\.actorId\) \}/)
})

test('the first search starts once the answers it is made of are confirmed; what is left is asked while it runs', async () => {
  const { searchStartsAfter, welcomeCards } = await import('../lib/welcome.ts')
  const read = { sells: 'Bread', summary: '', who: ['office managers'], industries: ['property management'], sizes: [], where: ['Oakville'], signals: ['opening a new office'], exclude: [], source: '' }
  const cards = welcomeCards(read)
  assert.deepEqual(cards.map(c => c.id), ['who', 'where', 'industries', 'sizes', 'signals'])
  assert.equal(searchStartsAfter(cards), 3, 'after the size card, with the signals card still to answer')
  // nothing left to answer meanwhile: the search starts from the last card's own button, as before
  assert.equal(searchStartsAfter(welcomeCards({ ...read, signals: [] })), -1)
  const page = (await import('node:fs')).readFileSync(new URL('../app/app/welcome/welcome-client.tsx', import.meta.url), 'utf8')
  assert.match(page, /!early && at === searchStartsAfter\(cards\)\) setEarly\(startSearch\(read, picks, query\)\)/)
  // an answer the running search was made of cannot be changed behind its back
  assert.match(page, /!\(searching && at === searchStartsAfter\(cards\) \+ 1\) && <button[^\n]*>Back<\/button>/)
  assert.match(page, /data-testid="welcome-searching">dazl is already searching while you answer this\.</)
})
