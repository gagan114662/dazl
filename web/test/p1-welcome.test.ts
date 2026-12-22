import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { sellerInput, firstName, readFailure, welcomeBuyer, welcomeQuery, welcomeRead } from '../lib/welcome.ts'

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

test('first search keeps the end of a valid exclusion in the saved buyer and the validated brief', async () => {
  const { firstSearchBrief, savedWelcomeBuyer } = await import('../lib/welcome.ts')
  const rule = 'Companies already working with one of our sales training partners or receiving individual coaching through a referral from founders in Toronto'
  assert.ok(rule.length > 120 && rule.length <= 160)
  const read = welcomeRead({ ...body, icp: { ...body.icp, exclude: [rule] } })!
  const query = welcomeQuery(read)!
  const buyer = welcomeBuyer(read, query)
  assert.deepEqual(read.exclude, [rule])
  assert.ok('exclude' in buyer)
  assert.deepEqual(buyer.exclude, [rule])
  assert.ok(!savedWelcomeBuyer({ ...buyer, exclude: [rule.slice(0, 120)] }, buyer))
  assert.ok(firstSearchBrief(read, query)?.endsWith('. Skip: ' + rule))
})

test('the 600 character limit uses complete rules, even when clipping them would make a search fit', async () => {
  const { firstSearchBrief } = await import('../lib/welcome.ts')
  const draft = { ...body.icp, signals: [], where: [], who: ['Sales teams'], exclude: ['a', 'b', 'c', 'd'].map(s => s.repeat(144)) }
  const read = welcomeRead({ ...body, icp: draft })!
  const query = welcomeQuery(read)!
  assert.equal((query + '. Skip: ' + draft.exclude.join('; ')).length, 601)
  assert.equal(firstSearchBrief(read, query), null)
  draft.exclude[3] = draft.exclude[3].slice(1)
  assert.equal(firstSearchBrief(welcomeRead({ ...body, icp: draft })!, query)?.length, 600)
})

test('a website or a description, never both, and no credentials, private schemes or clipped offers', () => {
  for (const url of ['example.com', 'https://example.com/product']) assert.deepEqual(sellerInput(url), { url })
  const description = 'I run a translation studio.'
  assert.deepEqual(sellerInput(description), { description })
  for (const bad of [' ', 'ftp://example.com', 'me@example.com', 'https://a:***@example.com', 'a'.repeat(601)]) assert.ok('error' in sellerInput(bad))
})

test('#2491 accepts a three-sentence description and keeps an inferred location once', () => {
  const description = 'We provide outsourced bookkeeping and monthly reporting for growing service businesses. Our team handles reconciliations, payroll support, and management accounts. Buyers use us when finance work is taking founders away from customers.'
  assert.ok(description.length > 150 && description.length <= 600)
  assert.deepEqual(sellerInput(description), { description })
  assert.ok('error' in sellerInput('x'.repeat(601)))

  const read = welcomeRead({ ...body, icp: { ...body.icp, who: ['Toronto-based dental practices'], industries: [], where: ['Toronto'], signals: [] } })!
  assert.equal(welcomeQuery(read), 'dental practices, Toronto')
  assert.deepEqual(welcomeBuyer(read, welcomeQuery(read)!).who, ['dental practices'], 'the saved audience matches the location-deduplicated preview')
})

test('reserve the protocol in saved URLs and disclose a counted trial failure', () => {
  assert.ok('error' in sellerInput('example.com/' + 'a'.repeat(185)))
  assert.ok('url' in sellerInput('example.com/' + 'a'.repeat(180)))
  assert.match(readFailure(503,{trial:'read_failed'}), /counted.*trial/i)
})

test('no additional buyer, sector or size gets submitted behind the visible audience', () => {
  const read = { ...welcomeRead(body)!, who: Array.from({length:3},(_,i)=>'w'.repeat(109)+i), industries: Array.from({length:4},(_,i)=>'i'.repeat(89)+i), where:['UK'] }
  const visible = welcomeQuery(read)!
  const buyer = welcomeBuyer(read,visible)
  assert.ok(read.who.every(group=>visible.includes(group)), 'prioritize buyer groups over optional industry detail')
  assert.ok('industries' in buyer)
  assert.ok(buyer.industries.every(industry=>visible.includes(industry)))
  assert.deepEqual(buyer.where,['UK'])
  const large = { ...read, who: Array.from({length:6},(_,i)=>'w'.repeat(109)+i), sizes:['50 employees'] }
  const shown = welcomeQuery(large)!
  const accepted = welcomeBuyer(large,shown)
  assert.ok('who' in accepted)
  assert.ok(large.who.some(group=>!shown.includes(group)))
  assert.deepEqual(accepted.who,large.who.filter(group=>shown.includes(group)))
  assert.ok(!shown.includes(large.sizes[0]))
  assert.deepEqual(accepted.sizes,[])
  assert.ok(!read.industries.some(industry=>!visible.includes(industry)&&buyer.industries?.includes(industry)))
})

test('a seller can search for the inferred buyers without an invented or required location', () => {
  const read = welcomeRead(body)!
  assert.equal(welcomeQuery(read), 'Office managers and Event planners, Oakville, Ontario')
  assert.equal(welcomeQuery({ ...read, where: [] }), 'Office managers and Event planners')
  assert.equal(welcomeQuery({ ...read, who: [], industries: ['Event venues'] }), 'Event venues, Oakville, Ontario')
  assert.equal(welcomeQuery({ ...read, who: [], industries: [] }), null, 'no search based on the seller alone')
  const corrected = welcomeBuyer(read, 'Hospitals in Porto')
  assert.deepEqual(corrected, {summary:'Hospitals in Porto'}, 'a correction replaces conflicting filters and summary')
  assert.deepEqual(welcomeBuyer(read, 'Hospitals\n  in\tPorto'), corrected, 'match the profile response after whitespace normalization')
  assert.deepEqual(welcomeBuyer(read, 'Office managers and Event planners,\nOakville, Ontario'), welcomeBuyer(read, welcomeQuery(read)!), 'whitespace alone must not erase the suggested filters')
  const accepted = welcomeBuyer(read, welcomeQuery(read)!)
  assert.deepEqual(accepted, {summary:body.icp.summary, who:read.who, where:read.where, signals:read.signals, sizes:[], industries:[], exclude:read.exclude})
  const long = { ...read, who: Array.from({length:6}, (_, i) => 'x'.repeat(117) + i) }
  assert.ok(welcomeQuery(long)!.length <= 600)
  assert.ok(welcomeQuery(long)!.endsWith('Oakville, Ontario'), 'never truncate location to fit extra suggestions')
})

test('the full brief counts all confirmed signals and exclusions; oversized constraints are never silently dropped', async () => {
  const welcome = await import('../lib/welcome.ts')
  const read = welcomeRead(body)!
  const search = welcomeQuery(read)!
  assert.equal(welcome.firstSearchBrief(read, search), search + '. Signs to look for: Hosting a staff event; Opening a new office. Skip: Other bakeries')
  assert.equal(welcome.firstSearchBrief(read, '  Hospitals  in Porto '), 'Hospitals in Porto')
  assert.equal(welcome.firstSearchBrief({ ...read, signals: [], exclude: [] }, search), search)
  const long = { ...read, exclude: Array.from({ length: 6 }, (_, i) => 'x'.repeat(117) + i) }
  assert.equal(welcome.firstSearchBrief(long, search), null)
})

test('the greeting uses the account\'s own first name or none; a failed read says why in plain words', () => {
  assert.equal(firstName('Gagan Arora'), 'Gagan'); assert.equal(firstName('  anne-marie  o\'neil'), 'anne-marie')
  for (const none of ['', null, 'testdazl681@gmail.com', '12345', 'x'.repeat(40)]) assert.equal(firstName(none), '')
  assert.match(readFailure(422, { error: 'js_only' }), /Describe what you sell instead/)
  assert.match(readFailure(429, {}), /several times in the last hour/)
  assert.equal(readFailure(503, { error: 'spend_unavailable', message: 'Your spend budget could not be checked just now.' }), 'Your spend budget could not be checked just now.')
  assert.doesNotMatch(readFailure(502, { error: 'provider_failed' }), /provider_failed|502/)
})

test('#2491 new-customer setup keeps only supported details and prefills the confirmed email', () => {
  const page = code('app/app/welcome/welcome-client.tsx')
  assert.match(page, /maxLength=\{600\}/)
  assert.match(page, /setRead\(typed \? \{ \.\.\.draft, signals: \[\], source \}/)
  assert.doesNotMatch(page, /replace any saved website/i)
  assert.doesNotMatch(code('lib/scan/waiting-list-copy.ts'), /saved leads/i)
  assert.match(code('app/verify/page.tsx'), /<SignInForm confirmed initialEmail=\{email\} \/>/)
  assert.match(code('app/sign-up/sign-up-form.tsx'), /defaultValue=\{initialEmail\}/)
})

test('one input and explicit search, with a refusal path; Home sends a new account there', () => {
  const page = code('app/app/welcome/welcome-client.tsx')
  assert.ok(page.indexOf("'/api/settings/profile'") < page.indexOf("fetch('/api/scan', {"))
  assert.equal((page.match(/className="btn-primary/g) ?? []).length, 1)
  for (const banned of ['95% fit', '% fit', 'console.log', 'welcome-card-', 'setEarly(']) assert.equal(page.includes(banned), false, banned)
  assert.match(page, /<TrialRefusalNotice reason=\{refused\.reason\}/)
  const box = code('app/app/leads/app-search-start.tsx')
  assert.match(box, /if \(needsOffer && sendToSetup && !skippedWelcome\(\)\) open\(WELCOME_HREF\)/)
  // Home sends a new account to the setup; Leads (results, and its box where the home page site is not in front) never
  // bounces away from itself (the release-gate auth smoke caught /app/leads landing on /app/welcome).
  assert.match(code('app/app/home-search.tsx'), /<AppSearchStart [^\n]*\bsendToSetup \/>/)
  assert.doesNotMatch(code('app/app/leads/leads-client.tsx'), /sendToSetup/)
  assert.match(code('app/api/auth/email/route.ts'), /\{ \.\.\.status, name: await accountName\(db, user\.actorId\) \}/)
})
