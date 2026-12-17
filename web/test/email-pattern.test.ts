import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { crawlJob, type Get } from '../lib/connectors/sitecrawl.ts'
import { publishedCandidateRowsForLeads, splitName, localFor, inferPattern, rankPattern, ownersOf, publishedFor, personalLocals, candidateAddress, usEvidence, verifyCandidates, candidateLabel, verifierFromEnv, recordEmailGuesses, migrateEmailGuess, type MailboxVerifier, type VerifyAnswer } from '../lib/people/email-pattern.ts'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Email finder part 1 (docs/design/email-finder.md): pattern inference only. Candidates are unverified, kept in their
// own tables, never shown and never sent. TEST-ONLY fixtures, no network.

test('names split to ascii first/last; honorifics and accents handled; single names rejected', () => {
  assert.deepEqual(splitName('Dr. Ana María López-Pérez'), { first: 'ana', last: 'lopezperez' })
  assert.deepEqual(splitName('Dana Lee'), { first: 'dana', last: 'lee' })
  assert.equal(splitName('Madonna'), null)
  assert.equal(localFor('flast', { first: 'dana', last: 'lee' }), 'dlee')
  assert.equal(candidateAddress({ first: 'ben', last: 'ortiz' }, 'acme.com', 'first.last'), 'ben.ortiz@acme.com')
})

test('only personal addresses on the company domain count: role boxes and other domains are ignored', () => {
  const html = 'dana.lee@acme.com sales@acme.com info@acme.com pat.kim@uk.acme.com x.y@gmail.com mailto:ben.ortiz@ACME.com'
  assert.deepEqual(personalLocals(html, 'acme.com').sort(), ['ben.ortiz', 'dana.lee', 'pat.kim'])
})

test('a format needs 2+ supporting people and must be strictly ahead; otherwise no pattern', () => {
  const dana = { first: 'dana', last: 'lee' }, ben = { first: 'ben', last: 'ortiz' }, cara = { first: 'cara', last: 'diaz' }
  assert.deepEqual(inferPattern(['dana.lee', 'ben.ortiz'], [dana, ben, cara]), { format: 'first.last', support: 2 })
  assert.equal(inferPattern(['dana.lee'], [dana, ben]), null) // one example is not a pattern
  assert.equal(inferPattern(['dana.lee', 'bortiz'], [dana, ben]), null) // two formats, one each: ambiguous
  assert.equal(inferPattern(['someone.else', 'other.person'], [dana, ben]), null) // addresses not matching any listed person
})

const html = (b: string) => `<html><body>${b}</body></html>`
const PROSE = '<p>We have served the community for many years and we care about every family that walks through our doors every single day.</p>'
async function crawlFixture(env: Record<string, string>, address = '120 Main St, Austin, TX 78701') {
  const db = new Database(':memory:'); migrateScan(db); migrateConnectors(db)
  const job = createJob(db, 'A', { business_name: 'Seller', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  db.prepare('INSERT INTO leads (id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence,score) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('L1', job, 'Acme Logistics', null, 'Acme Logistics is hiring', 'https://news.example.test/a', 'Acme Logistics is hiring', 90, 80)
  const pages: Record<string, string> = {
    '/a': html('<a href="https://acmelogistics.com/">site</a>'),
    '/robots.txt': 'User-agent: *\nAllow: /',
    '/': html(`Acme Logistics ${address} <a href="/team">Team</a><a href="/contact">Contact</a>`),
    '/team': html(`${PROSE}<h3>Dana Lee</h3><p>CEO</p><h3>Ben Ortiz</h3><p>CFO</p><h3>Cara Diaz</h3><p>COO</p><p>Press: dana.lee@acmelogistics.com, ben.ortiz@acmelogistics.com</p>`),
    '/contact': html('<a href="mailto:hello@acmelogistics.com">hello</a>'),
  }
  const get: Get = async url => { const p = pages[new URL(url).pathname]; return p !== undefined ? { status: 200, body: p, finalUrl: url } : { status: 404, body: '', finalUrl: url } }
  await crawlJob(db, 'A', job, { get, gapMs: 0, env, now: Date.parse('2026-10-26T12:00:00Z') })
  return db
}

test('flag on (#1036 / #1250): no format is learned and no address is built; only the addresses the people PRINTED are recorded, as published', async () => {
  const db = await crawlFixture({ EMAIL_GUESS_ENABLED: '1' })
  assert.equal(db.prepare('SELECT count(*) FROM email_patterns').pluck().get(), 0)
  const cands = db.prepare('SELECT address, tier, country_basis FROM email_candidates ORDER BY address').all()
  assert.deepEqual(cands, [
    { address: 'ben.ortiz@acmelogistics.com', tier: 'published', country_basis: 'homepage address: Austin, TX 78701' },
    { address: 'dana.lee@acmelogistics.com', tier: 'published', country_basis: 'homepage address: Austin, TX 78701' },
  ], 'Cara Diaz printed nothing: no address is built for her')
  const enr = db.prepare("SELECT value FROM lead_enrichments WHERE kind NOT IN ('domain', 'domain_check', 'tech_scan')").all() as { value: string }[]
  assert.ok(enr.every(e => !e.value.includes('cara.diaz')), JSON.stringify(enr))
  assert.deepEqual(enr.filter(e => /ben\.ortiz@|dana\.lee@/.test(e.value)).map(e => e.value).sort(), ['ben.ortiz@acmelogistics.com', 'dana.lee@acmelogistics.com'])
})

test('flag off (default, prod): no pattern and no guesses, but addresses the people PRINTED on the site are recorded as published (#1036 decision 2026-11-12) and shown on the lead as published contacts', async () => {
  const db = await crawlFixture({})
  const n = (sql: string) => { try { return (db.prepare(sql).get() as { n: number }).n } catch { return 0 } }
  assert.equal(n('SELECT count(*) n FROM email_patterns'), 0, 'no pattern without the flag')
  assert.equal(n("SELECT count(*) n FROM email_candidates WHERE tier = 'guessed'"), 0, 'no guesses without the flag (Cara Diaz printed nothing: no address for her)')
  assert.deepEqual(db.prepare("SELECT person, address, source_url FROM email_candidates WHERE tier = 'published' ORDER BY address").all(),
    [{ person: 'Ben Ortiz, CFO', address: 'ben.ortiz@acmelogistics.com', source_url: 'https://acmelogistics.com/team' }, { person: 'Dana Lee, CEO', address: 'dana.lee@acmelogistics.com', source_url: 'https://acmelogistics.com/team' }])
  const enr = db.prepare("SELECT kind, value FROM lead_enrichments WHERE kind NOT IN ('domain', 'domain_check', 'tech_scan') ORDER BY kind, value").all()
  // #1036 (Hermes 23:37): the printed personal addresses are on the lead after the scan too, as published contacts (the guess flag is
  // irrelevant to them); the crawl's other output is unchanged
  assert.deepEqual(enr, [{ kind: 'email', value: 'ben.ortiz@acmelogistics.com' }, { kind: 'email', value: 'dana.lee@acmelogistics.com' }, { kind: 'email', value: 'hello@acmelogistics.com' }, { kind: 'person', value: 'Ben Ortiz, CFO' }, { kind: 'person', value: 'Cara Diaz, COO' }, { kind: 'person', value: 'Dana Lee, CEO' }])
})

// ---- part 2: US only (docs/DECISIONS.md 2026-10-26). Unknown country = not US. ----
test('US-only eligibility remains for guessed addresses while crawl stores published addresses worldwide', async () => {
  assert.deepEqual(usEvidence('Visit us at 9 Elm St, Brooklyn, NY 11201'), { us: true, basis: 'homepage address: Brooklyn, NY 11201' })
  assert.equal(usEvidence('100 King St W, Toronto, ON M5X 1A9').us, false)
  assert.equal(usEvidence('Toronto, ON M5X 1A9 and Buffalo, NY 14202').us, false) // a Canadian address present: refuse, do not guess
  assert.equal(usEvidence('Austin, TX 78701', ['Canada']).us, false)
  assert.equal(usEvidence('We ship worldwide').us, false)
  assert.equal(usEvidence(undefined).us, false)
  assert.equal(usEvidence('Springfield, ZZ 12345').us, false) // not a US state code
  for (const addr of ['100 King St W, Toronto, ON M5X 1A9', 'serving customers everywhere']) {
    const db = await crawlFixture({ EMAIL_GUESS_ENABLED: '1' }, addr)
    assert.deepEqual(db.prepare("SELECT address, tier FROM email_candidates ORDER BY address").all(), [
      { address: 'ben.ortiz@acmelogistics.com', tier: 'published' },
      { address: 'dana.lee@acmelogistics.com', tier: 'published' },
    ], addr)
    assert.equal(db.prepare('SELECT COUNT(*) FROM email_patterns').pluck().get(), 0, addr)
  }
})

test('recordEmailGuesses writes nothing with the flag off, even when called directly', () => {
  const db = new Database(':memory:')
  const r = recordEmailGuesses(db, 'A', 'L1', 'acme.com', ['dana.lee', 'ben.ortiz'], ['Dana Lee, CEO', 'Ben Ortiz, CFO'], { env: {}, homeText: 'Austin, TX 78701' })
  assert.equal(r, null)
  assert.equal((db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'email_candidates'").get() as { n: number }).n, 0)
})

// ---- part 3: mailbox verification, fail closed, capped. Fake verifiers only: no network, no paid call. ----
function legacyGuesses(db: Database.Database, lead: string, addresses: string[], confidence = 'high', format = 'first.last') {
  migrateEmailGuess(db)
  const ins = db.prepare("INSERT INTO email_candidates (tenant_id, lead_id, person, address, format, country_basis, tier, confidence) VALUES ('A', ?, ?, ?, ?, 'homepage address: Austin, TX 78701', 'guessed', ?)")
  for (const a of addresses) ins.run(lead, a.split('@')[0], a, format, confidence)
}
function seeded() {
  const db = new Database(':memory:')
  const on = { EMAIL_GUESS_ENABLED: '1', EMAIL_VERIFY_DAILY_CAP: '10' }
  // #1036 / #1250: the crawl no longer writes guesses; these are guessed rows an earlier release left at rest (the scan runner's
  // after-run mailbox check still reads them, #1037)
  legacyGuesses(db, 'L1', ['dana.lee', 'ben.ortiz', 'cara.diaz', 'eve.ng', 'finn.roe'].map(l => `${l}@acme.com`))
  return { db, on }
}
const fake = (answers: Record<string, VerifyAnswer | Error>, calls: string[] = []): MailboxVerifier => ({
  name: 'fake', async verify(a) { calls.push(a); const x = answers[a]; if (x instanceof Error) throw x; return x ?? { outcome: 'unknown' } },
})
const rows = (db: Database.Database) => db.prepare('SELECT address, verification, verifier, checked_at, country_basis FROM email_candidates ORDER BY address').all() as { address: string; verification: string; verifier: string | null; checked_at: number | null; country_basis: string | null }[]

test('only an explicit deliverable answer verifies; catch-all, undeliverable, unknown, refused and errors stay non-verified and are surfaced', async () => {
  const { db, on } = seeded()
  const v = fake({
    'dana.lee@acme.com': { outcome: 'deliverable' }, 'ben.ortiz@acme.com': { outcome: 'catch_all' }, 'cara.diaz@acme.com': { outcome: 'undeliverable' },
    'eve.ng@acme.com': new Error('timeout'), 'finn.roe@acme.com': { outcome: 'refused' },
  })
  const run = await verifyCandidates(db, 'A', 'L1', v, { env: on, now: Date.parse('2026-11-06T12:00:00Z') })
  assert.deepEqual(run, { checked: 5, verified: 1, capped: 0, skipped: null })
  const got = Object.fromEntries(rows(db).map(r => [r.address, r.verification]))
  assert.deepEqual(got, { 'ben.ortiz@acme.com': 'catch_all', 'cara.diaz@acme.com': 'undeliverable', 'dana.lee@acme.com': 'verified', 'eve.ng@acme.com': 'uncertain', 'finn.roe@acme.com': 'refused' })
  const labels = Object.fromEntries(rows(db).map(r => [r.address, candidateLabel(r)]))
  assert.equal(labels['dana.lee@acme.com'], 'guessed, verified')
  assert.equal(labels['ben.ortiz@acme.com'], 'guessed, catch-all')
  assert.equal(labels['eve.ng@acme.com'], 'guessed, uncertain')
  for (const r of rows(db)) assert.ok(r.verifier === 'fake' && r.checked_at && r.country_basis, 'provenance kept on every checked row')
  assert.ok(Object.values(labels).every(l => !/published/.test(l)))
  // A garbage answer is not a pass.
  const g = seeded()
  await verifyCandidates(g.db, 'A', 'L1', { name: 'odd', verify: async () => ({ outcome: 'yes' } as unknown as VerifyAnswer) }, { env: g.on })
  assert.ok(rows(g.db).every(r => r.verification === 'uncertain'))
})

test('a verified label needs its provenance; an unfinished (pending) check is never verified', () => {
  assert.equal(candidateLabel({ verification: 'verified', checked_at: null, verifier: 'x', country_basis: 'b' }), 'guessed, uncertain')
  assert.equal(candidateLabel({ verification: 'verified', checked_at: 1, verifier: 'x', country_basis: null }), 'guessed, uncertain')
  assert.equal(candidateLabel({ verification: 'pending', checked_at: 1, verifier: 'x', country_basis: 'b' }), 'guessed, uncertain')
  assert.equal(candidateLabel({ verification: 'none', checked_at: null, verifier: null, country_basis: 'b' }), 'guessed')
})

test('the daily cap is enforced in code before any call, per tenant, and persists across runs', async () => {
  const { db } = seeded()
  const calls: string[] = []
  const env = { EMAIL_GUESS_ENABLED: '1', EMAIL_VERIFY_DAILY_CAP: '2' }, now = Date.parse('2026-11-06T12:00:00Z')
  const a = await verifyCandidates(db, 'A', 'L1', fake({}, calls), { env, now })
  assert.deepEqual(a, { checked: 2, verified: 0, capped: 3, skipped: null })
  const b = await verifyCandidates(db, 'A', 'L1', fake({}, calls), { env, now: now + 3600_000 })
  assert.equal(b.checked, 0); assert.equal(calls.length, 2)
  const c = await verifyCandidates(db, 'A', 'L1', fake({}, calls), { env, now: now + 86_400_000 }) // next UTC day
  assert.equal(c.checked, 2); assert.equal(calls.length, 4)
  // A provider call that never returns still holds its slot (reserved before the call).
  const d = seeded(); const hung: string[] = []
  const ac = new AbortController()
  const p = verifyCandidates(d.db, 'A', 'L1', { name: 'hang', verify: async (x) => { hung.push(x); ac.abort(); throw new Error('aborted') } }, { env: { ...env, EMAIL_VERIFY_DAILY_CAP: '1' }, now, signal: ac.signal })
  await p
  assert.equal(hung.length, 1)
  assert.equal((d.db.prepare("SELECT count(*) n FROM email_candidates WHERE checked_at IS NOT NULL").get() as { n: number }).n, 1)
})

test('nothing runs when off: flag off, no verifier, cap 0 (default); no provider is wired in production', async () => {
  const { db } = seeded()
  const calls: string[] = []
  assert.equal((await verifyCandidates(db, 'A', 'L1', fake({}, calls), { env: { EMAIL_VERIFY_DAILY_CAP: '5' } })).skipped, 'EMAIL_GUESS_ENABLED is off')
  assert.equal((await verifyCandidates(db, 'A', 'L1', fake({}, calls), { env: { EMAIL_GUESS_ENABLED: '1' } })).skipped, 'EMAIL_VERIFY_DAILY_CAP is 0')
  assert.equal((await verifyCandidates(db, 'A', 'L1', null, { env: { EMAIL_GUESS_ENABLED: '1', EMAIL_VERIFY_DAILY_CAP: '5' } })).skipped, 'no verifier configured')
  assert.equal(calls.length, 0)
  assert.equal(verifierFromEnv({ EMAIL_GUESS_ENABLED: '1', EMAIL_VERIFY_DAILY_CAP: '5', EMAIL_VERIFY_PROVIDER: 'anything' }), null)
  assert.ok(rows(db).every(r => r.verification === 'none' && r.checked_at === null))
})

test('a candidate without US provenance is never checked; other tenants are untouched', async () => {
  const { db, on } = seeded()
  migrateEmailGuess(db)
  db.prepare("INSERT INTO email_candidates (tenant_id, lead_id, person, address, format) VALUES ('A','L1','Zed Old, CEO','zed.old@acme.com','first.last')").run()
  db.prepare("INSERT INTO email_candidates (tenant_id, lead_id, person, address, format, country_basis) VALUES ('B','L1','Bo B, CEO','bo.b@acme.com','first.last','homepage address: Austin, TX 78701')").run()
  const calls: string[] = []
  await verifyCandidates(db, 'A', 'L1', fake({}, calls), { env: on })
  assert.ok(!calls.includes('zed.old@acme.com') && !calls.includes('bo.b@acme.com'))
})

test('boundary: only the email finder module reads or writes the candidate tables', () => {
  const root = new URL('..', import.meta.url).pathname
  const hits: string[] = []
  const walk = (dir: string) => {
    for (const f of readdirSync(join(root, dir))) {
      const rel = `${dir}/${f}`
      if (f === 'node_modules' || f.startsWith('.')) continue
      if (statSync(join(root, rel)).isDirectory()) walk(rel)
      else if (/\.(ts|tsx|mts)$/.test(f) && /email_candidates|email_patterns/.test(readFileSync(join(root, rel), 'utf8'))) hits.push(rel)
    }
  }
  walk('lib'); walk('app')
  // #1036: the lead-deletion paths (and the staging real-company check's cleanup) also DELETE these rows with their leads (delete-only; they never read or write a candidate).
  // #1036: the finder's own module beside email-pattern.ts: verify-usage.ts (counts the mailbox checks the caps count). Neither is a contact
  // consumer: nothing under lib/outreach or app/ reads the table (legal-policy.test.ts), and a guess is never a draft recipient.
  // 6ee95d8d / 3fb46750: the scan runner removes a bare discovery lead nobody acted on (removeBareLead, withdrawDiscoveryLead)
  // and deletes its rows in these tables with it: another delete-only lead-deletion path.
  assert.deepEqual(hits.filter(h => !h.startsWith('lib/db/')).sort(), ['lib/people/email-pattern.ts', 'lib/people/verify-usage.ts', 'lib/scan/commenter-import.ts', 'lib/scan/real-company-check.ts', 'lib/scan/runner.ts', 'lib/signals/first-party.ts'])
  for (const f of ['lib/scan/commenter-import.ts', 'lib/scan/real-company-check.ts', 'lib/scan/runner.ts', 'lib/signals/first-party.ts']) for (const m of readFileSync(join(root, f), 'utf8').matchAll(/[^\n]*(?:email_candidates|email_patterns)[^\n]*/g)) assert.match(m[0], /DELETE FROM|'email_candidates', 'email_patterns'|no such table|\/\//, `${f}: delete-only: ${m[0].trim()}`)
})

// ---- free-first finder: published tier with provenance, pattern confidence, only high-confidence guesses checked ----
test('crawl: addresses printed on the confirmed site are stored as published, exactly, with the page they were on; nothing else', async () => {
  const db = await crawlFixture({ EMAIL_GUESS_ENABLED: '1' })
  const r = db.prepare('SELECT address, tier, source_url, confidence FROM email_candidates ORDER BY address').all() as { address: string; tier: string; source_url: string | null; confidence: string | null }[]
  assert.deepEqual(r.map(x => [x.address, x.tier, x.source_url, x.confidence]), [
    ['ben.ortiz@acmelogistics.com', 'published', 'https://acmelogistics.com/team', null],
    ['dana.lee@acmelogistics.com', 'published', 'https://acmelogistics.com/team', null],
  ])
  assert.equal(db.prepare('SELECT count(*) FROM email_patterns').pluck().get(), 0, 'no learned format is kept')
  const label = (a: string) => candidateLabel(db.prepare('SELECT * FROM email_candidates WHERE address = ?').get(a) as Parameters<typeof candidateLabel>[0])
  assert.equal(label('dana.lee@acmelogistics.com'), 'published')
})

test('a published address keeps its printed domain; a guess never claims published; no page URL means not published', () => {
  const db = new Database(':memory:'); const env = { EMAIL_GUESS_ENABLED: '1' }
  const r = recordEmailGuesses(db, 'A', 'L1', 'acme.com', ['pat.kim'], ['Pat Kim, CEO', 'Lou Fay, CTO'], { env, homeText: 'Austin, TX 78701', seen: [{ address: 'pat.kim@uk.acme.com', url: 'https://acme.com/team' }, { address: 'lou.fay@gmail.com', url: 'https://acme.com/team' }] })
  assert.deepEqual(r, { format: null, confidence: null, candidates: 0, published: 1, ambiguous: 0 })
  const rows2 = db.prepare('SELECT address, tier, source_url, confidence FROM email_candidates ORDER BY address').all()
  assert.deepEqual(rows2, [
    // lou.fay printed only a gmail address: another domain is never "published" for this company, and nothing is built for him
    { address: 'pat.kim@uk.acme.com', tier: 'published', source_url: 'https://acme.com/team', confidence: null },
  ])
  assert.equal(candidateLabel({ verification: 'none', checked_at: null, verifier: null, country_basis: 'b', tier: 'published', source_url: null }), 'guessed')
  assert.equal(candidateLabel({ verification: 'verified', checked_at: 1, verifier: 'x', country_basis: 'b', tier: 'guessed', source_url: 'https://x' }), 'guessed, verified')
})

test('pattern confidence is graded by evidence: high, medium (mixed formats), low (one example), none (tie)', () => {
  const p = (f: string, l: string) => ({ first: f, last: l })
  const dana = p('dana', 'lee'), ben = p('ben', 'ortiz'), cara = p('cara', 'diaz'), eve = p('eve', 'ng')
  assert.deepEqual(pick(rankPattern(['dana.lee', 'ben.ortiz', 'cara.diaz'], [dana, ben, cara])), { format: 'first.last', support: 3, runnerUp: 0, confidence: 'high', score: 95 })
  assert.deepEqual(pick(rankPattern(['dana.lee', 'ben.ortiz'], [dana, ben])), { format: 'first.last', support: 2, runnerUp: 0, confidence: 'high', score: 90 })
  assert.deepEqual(pick(rankPattern(['dana.lee', 'ben.ortiz', 'eng'], [dana, ben, eve])), { format: 'first.last', support: 2, runnerUp: 1, confidence: 'medium', score: 47 })
  assert.deepEqual(pick(rankPattern(['dlee'], [dana, ben])), { format: 'flast', support: 1, runnerUp: 0, confidence: 'low', score: 35 })
  assert.equal(rankPattern(['dana.lee', 'bortiz'], [dana, ben]), null)
  assert.equal(rankPattern([], [dana]), null)
  // inferPattern (the "is there a pattern of record" rule) still needs 2+ supporters.
  assert.equal(inferPattern(['dlee'], [dana, ben]), null)
})
const pick = (r: ReturnType<typeof rankPattern>) => r && { format: r.format, support: r.support, runnerUp: r.runnerUp, confidence: r.confidence, score: r.score }

test('only high-confidence guesses are eligible for the mailbox check; published and medium/low never are', async () => {
  const db = new Database(':memory:'); const on = { EMAIL_GUESS_ENABLED: '1', EMAIL_VERIFY_DAILY_CAP: '50' }
  // guessed rows an earlier release left at rest (the crawl writes none now), and a published one
  legacyGuesses(db, 'L1', ['bortiz@acme.com'], 'low', 'flast')
  legacyGuesses(db, 'L2', ['eve.ng@beta.com', 'kai.su@beta.com'], 'medium')
  legacyGuesses(db, 'L3', ['kai.su@gamma.com'], 'high')
  recordEmailGuesses(db, 'A', 'L3', 'gamma.com', [], ['Dana Lee, CEO'], { env: on, homeText: 'Austin, TX 78701', seen: [{ address: 'dana.lee@gamma.com', url: 'https://gamma.com/about' }] })
  const calls: string[] = []
  for (const lead of ['L1', 'L2', 'L3']) await verifyCandidates(db, 'A', lead, fake({}, calls), { env: on })
  assert.deepEqual(calls, ['kai.su@gamma.com'])
  assert.ok((db.prepare("SELECT count(*) n FROM email_candidates WHERE confidence IN ('medium','low')").get() as { n: number }).n >= 2)
})

test('free-first stores the published address and records no guesses on a non-US site', () => {
  const db = new Database(':memory:')
  const r = recordEmailGuesses(db, 'A', 'L1', 'acme.ca', ['dana.lee', 'ben.ortiz'], ['Dana Lee, CEO', 'Ben Ortiz, CFO'], { env: { EMAIL_GUESS_ENABLED: '1' }, homeText: '100 King St W, Toronto, ON M5X 1A9', seen: [{ address: 'dana.lee@acme.ca', url: 'https://acme.ca/team' }] })
  assert.deepEqual(r, { format: null, confidence: null, candidates: 0, published: 1, ambiguous: 0 })
  assert.deepEqual(db.prepare('SELECT address, country_basis, tier FROM email_candidates').all(),
    [{ address: 'dana.lee@acme.ca', country_basis: 'homepage states a Canadian address', tier: 'published' }])
})

// ---- ambiguity (Instinct review 2026-11-06): a printed address two named people could own is nobody's ----
test('two named people fit one printed address: attributed to neither; nothing is built for anyone', () => {
  const db = new Database(':memory:'); const env = { EMAIL_GUESS_ENABLED: '1' }
  const anna = { first: 'anna', last: 'smith' }, alex = { first: 'alex', last: 'smith' }
  assert.deepEqual(ownersOf('asmith', [anna, alex]).map(n => n.first).sort(), ['alex', 'anna'])
  const seen = [{ address: 'asmith@acme.com', url: 'https://acme.com/team' }]
  assert.equal(publishedFor(anna, seen, [anna, alex]), null)
  assert.equal(publishedFor(alex, seen, [anna, alex]), null)
  // One ambiguous address cannot count as two supporters of 'flast'.
  assert.equal(rankPattern(['asmith'], [anna, alex]), null)
  const r = recordEmailGuesses(db, 'A', 'L1', 'acme.com', ['asmith'], ['Anna Smith, CEO', 'Alex Smith, CFO'], { env, homeText: 'Austin, TX 78701', seen })
  assert.equal(r, null) // nothing attributable: no published row, no pattern, nothing stored
  assert.equal((db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'email_candidates'").get() as { n: number }).n, 0)
  // With a real pattern from other people, the ambiguous pair still gets no published row and no colliding guess.
  const r2 = recordEmailGuesses(db, 'A', 'L2', 'acme.com', ['asmith', 'dlee', 'bortiz'], ['Anna Smith, CEO', 'Alex Smith, CFO', 'Dana Lee, COO', 'Ben Ortiz, VP', 'Cara Diaz, VP'], { env, homeText: 'Austin, TX 78701', seen: [...seen, { address: 'dlee@acme.com', url: 'https://acme.com/team' }, { address: 'bortiz@acme.com', url: 'https://acme.com/team' }] })
  assert.deepEqual(r2, { format: null, confidence: null, candidates: 0, published: 2, ambiguous: 1 })
  const rows = db.prepare("SELECT person, address, tier FROM email_candidates WHERE lead_id = 'L2' ORDER BY address").all()
  assert.deepEqual(rows, [
    { person: 'Ben Ortiz, VP', address: 'bortiz@acme.com', tier: 'published' },
    { person: 'Dana Lee, COO', address: 'dlee@acme.com', tier: 'published' },
  ], 'the Smiths get nothing; Cara Diaz printed nothing, so no address is built for her')
  assert.equal(db.prepare('SELECT count(*) FROM email_patterns').pluck().get(), 0)
})

test('one clear match: the printed address is attributed to the only named person it fits', () => {
  const db = new Database(':memory:'); const env = { EMAIL_GUESS_ENABLED: '1' }
  const anna = { first: 'anna', last: 'smith' }, ben = { first: 'ben', last: 'ortiz' }
  const seen = [{ address: 'asmith@acme.com', url: 'https://acme.com/team' }]
  assert.deepEqual(publishedFor(anna, seen, [anna, ben]), seen[0])
  assert.equal(publishedFor(ben, seen, [anna, ben]), null)
  const r = recordEmailGuesses(db, 'A', 'L1', 'acme.com', ['asmith'], ['Anna Smith, CEO', 'Ben Ortiz, CFO'], { env, homeText: 'Austin, TX 78701', seen })
  assert.deepEqual(r, { format: null, confidence: null, candidates: 0, published: 1, ambiguous: 0 })
  assert.deepEqual(db.prepare('SELECT person, address, tier, source_url FROM email_candidates ORDER BY address').all(), [
    { person: 'Anna Smith, CEO', address: 'asmith@acme.com', tier: 'published', source_url: 'https://acme.com/team' },
  ], 'Ben Ortiz printed nothing: no address is built for him')
  // The same person listed twice (two titles) is still one owner, not an ambiguity.
  assert.deepEqual(publishedFor(anna, seen, [anna, { ...anna }, ben]), seen[0])
})

test('#1036 / #1250: a learned format builds no address at all, even with guessing on and two supporting people', () => {
  const db = new Database(':memory:'); const env = { EMAIL_GUESS_ENABLED: '1' }
  const r = recordEmailGuesses(db, 'A', 'L1', 'acme.com', ['dlee', 'bortiz'], ['Dana Lee, CEO', 'Ben Ortiz, CFO', 'Jon Park, VP', 'Jen Park, VP'], { env, homeText: 'Austin, TX 78701' })
  assert.equal(r, null)
  assert.equal((db.prepare("SELECT count(*) n FROM sqlite_master WHERE name = 'email_candidates'").get() as { n: number }).n, 0)
})

test('published is never eligible for the mailbox check, even with confidence high from an inconsistent write', async () => {
  const db = new Database(':memory:'); migrateEmailGuess(db); const on = { EMAIL_GUESS_ENABLED: '1', EMAIL_VERIFY_DAILY_CAP: '50' }
  db.prepare("INSERT INTO email_candidates (tenant_id, lead_id, person, address, format, country_basis, tier, source_url, confidence) VALUES ('A','L1','Dana Lee, CEO','dana.lee@acme.com','published','homepage address: Austin, TX 78701','published','https://acme.com/team','high')").run()
  const calls: string[] = []
  const r = await verifyCandidates(db, 'A', 'L1', fake({}, calls), { env: on })
  assert.deepEqual(calls, [])
  assert.equal(r.checked, 0)
  assert.equal((db.prepare('SELECT verification FROM email_candidates').get() as { verification: string }).verification, 'none')
})

// #1036 / #1250: a guessed row an earlier release stored is upgraded to the published row once the site prints that exact address
// (the key is lead_id + address); a published row is never overwritten; another tenant's row under the same key is never touched.
test('#1036 #1250 a stored guess at the address the site now prints becomes the published row; published and other-tenant rows stay', () => {
  const db = new Database(':memory:'); const home = '120 Main St, Austin, TX 78701'
  legacyGuesses(db, 'L1', ['dana.lee@acme.com'])
  const rec = (url: string, tenant = 'A', lead = 'L1') => recordEmailGuesses(db, tenant, lead, 'acme.com', [], ['Dana Lee, CEO'], { env: {}, homeText: home, seen: [{ address: 'dana.lee@acme.com', url }] })
  assert.equal(rec('https://acme.com/team')?.published, 1)
  const row = () => db.prepare("SELECT tenant_id, person, tier, format, source_url FROM email_candidates WHERE lead_id = 'L1' AND address = 'dana.lee@acme.com'").get()
  assert.deepEqual(row(), { tenant_id: 'A', person: 'Dana Lee, CEO', tier: 'published', format: 'published', source_url: 'https://acme.com/team' })
  assert.equal(db.prepare("SELECT confidence FROM email_candidates WHERE lead_id = 'L1'").pluck().get(), null, 'no guess confidence is carried onto the published row')
  assert.deepEqual(publishedCandidateRowsForLeads(db, 'A', ['L1']).L1?.map(r => [r.address, r.source_url]), [['dana.lee@acme.com', 'https://acme.com/team']])
  // a later crawl printing it on another page never overwrites the published row
  assert.equal(rec('https://acme.com/about')?.published, 0)
  assert.deepEqual(row(), { tenant_id: 'A', person: 'Dana Lee, CEO', tier: 'published', format: 'published', source_url: 'https://acme.com/team' })
  // tenant B's guessed row under the same key is never rewritten by tenant A's crawl
  db.prepare("INSERT INTO email_candidates (tenant_id, lead_id, person, address, format, country_basis, tier, confidence) VALUES ('B', 'L9', 'Dana Lee', 'dana.lee@acme.com', 'first.last', 'x', 'guessed', 'high')").run()
  assert.equal(rec('https://acme.com/team', 'A', 'L9')?.published, 0)
  assert.deepEqual(db.prepare("SELECT tenant_id, tier, source_url FROM email_candidates WHERE lead_id = 'L9'").get(), { tenant_id: 'B', tier: 'guessed', source_url: null })
  assert.deepEqual(publishedCandidateRowsForLeads(db, 'A', ['L9']), {})
})

