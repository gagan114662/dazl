import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileTargeting, evaluatePlan, planConditions, signalReadings, UNREAD_WORDING } from '../lib/scan/targeting.ts'
import { endsInTitleNoun, hiringSignalText, requestedHiringRoles } from '../lib/scan/hiring-role-match.ts'
import { salesHiringRequired } from '../lib/scan/sales-hiring-required.ts'
import { HIRING_WORDINGS } from '../lib/scan/signal-wordings.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { firstSearchBrief, welcomeQuery } from '../lib/welcome.ts'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { createJob } from '../lib/scan/store-db.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'

const read = { sells: 'Training', source: '', summary: 'Independent firms', who: ['Independent firms'], where: [], industries: [], sizes: [], signals: [] as string[], exclude: [] as string[] }
const reading = (phrase: string) => {
  const draft = { ...read, signals: [phrase] }
  const brief = firstSearchBrief(draft, welcomeQuery(draft)!)!
  assert.ok(brief.endsWith(phrase), 'the reviewed wording is kept as written')
  return [brief, firstSearchBrief(draft, phrase)!].map(input => ({ input, icp: JSON.stringify(draft), plan: compileTargeting(input, JSON.stringify(draft)) }))
}
const yes = { truth: 'pass' as const, reason: 'active vacancy' }

// The wordings #2084 names ("stellt ein", "contratando", "Einstellungsstopp aufgehoben") and the one its review traced on a fresh
// workspace ("Wir stellen SDRs ein") are in these lists as written there; the rest are the same statements in the other languages.
const POSITIVE: [lang: string, wording: string][] = [
  ['de', 'Wir stellen SDRs ein'], ['de', 'stellt SDRs ein'],
  ['es', 'contratando SDRs'], ['es', 'están contratando SDRs'],
  ['fr', 'recrute des SDR'], ['fr', 'Nous embauchons des SDR'],
  ['ja', 'SDRを採用中'], ['ja', 'SDRを募集しています'],
]
const NEGATED: [lang: string, wording: string][] = [
  ['de', 'stellt keine SDRs ein'], ['de', 'hat aufgehört, SDRs einzustellen'],
  ['es', 'no está contratando SDRs'], ['es', 'dejó de contratar SDRs'],
  ['fr', 'ne recrute pas de SDR'], ['fr', 'a cessé de recruter des SDR'],
  ['ja', 'SDRを採用していない'], ['ja', 'SDRの採用を停止'],
]
const FREEZE: [lang: string, frozen: string, lifted: string][] = [
  ['de', 'Einstellungsstopp', 'Einstellungsstopp aufgehoben'],
  ['es', 'congelación de contrataciones', 'congelación de contrataciones levantada'],
  ['fr', 'gel des embauches', 'gel des embauches levé'],
  ['ja', '採用凍結', '採用凍結を解除'],
]

test('#2084 a positive hiring wording in German, Spanish, French and Japanese compiles to the plan English compiles to', () => {
  const english = planConditions(compileTargeting('hiring SDRs').root)[0].cond
  for (const [lang, phrase] of POSITIVE) for (const { input, icp, plan } of reading(phrase)) {
    const conditions = planConditions(plan.root)
    assert.equal(conditions.length, 1, `${lang}: ${input}`)
    assert.equal(conditions[0].negated, false, `${lang}: ${input}`)
    assert.equal(conditions[0].cond.kind, english.kind)
    assert.equal(conditions[0].cond.within_days, english.within_days)
    assert.equal(plan.unproven.length, 0, `${lang}: ${input}`)
    assert.equal(requestedHiringRoles(input)[0]?.normalized, 'sdr', `${lang}: ${input}`)
    assert.equal(salesHiringRequired(input, icp), true, `${lang}: ${input}`)
  }
})

test('#2084 a negated or stopped hiring wording never compiles positive, in any of the four languages', () => {
  const english = planConditions(compileTargeting('not hiring SDRs').root)
  assert.deepEqual(english.map(c => [c.cond.kind, c.negated]), [['hiring', true]])
  for (const [lang, phrase] of NEGATED) for (const { input, icp, plan } of reading(phrase)) {
    const conditions = planConditions(plan.root)
    assert.deepEqual(conditions.map(c => [c.cond.kind, c.negated]), [['hiring', true]], `${lang}: ${input}`)
    assert.deepEqual(requestedHiringRoles(input, icp), [], `${lang}: no posting is asked for`)
    assert.equal(salesHiringRequired(input, icp), false, `${lang}: ${input}`)
    assert.equal(evaluatePlan(plan, { C1: yes }).truth, 'fail', `${lang}: an open vacancy contradicts it`)
    assert.equal(evaluatePlan(plan, {}).truth, 'unknown', `${lang}: no posting found proves nothing`)
  }
})

test('#2084 a hiring freeze never compiles positive; a lifted freeze compiles to hiring', () => {
  for (const [lang, frozen, lifted] of FREEZE) {
    for (const { input, icp, plan } of reading(frozen)) {
      assert.deepEqual(planConditions(plan.root).map(c => [c.cond.kind, c.negated]), [['hiring', true]], `${lang}: ${input}`)
      assert.deepEqual(requestedHiringRoles(input, icp), [], `${lang}: ${input}`)
      assert.equal(evaluatePlan(plan, { C1: yes }).truth, 'fail')
    }
    for (const { input, plan } of reading(lifted)) {
      assert.deepEqual(planConditions(plan.root).map(c => [c.cond.kind, c.negated, c.cond.within_days]), [['hiring', false, 90]], `${lang}: ${input}`)
      assert.equal(plan.unproven.length, 0, `${lang}: ${input}`)
    }
  }
})

test('#2084 a wording with no positive condition still produces nothing to search for', () => {
  for (const phrase of ['Wir wachsen schnell', 'empresa familiar', 'société en pleine croissance', '急成長している会社', 'stellt keine Vertriebsleute ein', 'ne recrute plus']) {
    const plan = compileTargeting(phrase, JSON.stringify({ signals: [phrase] }))
    assert.equal(planConditions(plan.root).filter(c => !c.negated).length, 0, phrase)
    assert.equal(salesHiringRequired(phrase, null), false, phrase)
  }
  // two Japanese clauses closed by their own full stop stay two readings
  assert.deepEqual(planConditions(compileTargeting('SDRを採用中。採用凍結。').root).map(c => [c.cond.role, c.negated]), [['SDR', false], ['', true]])
  // a negation the table has no row for is left unread, never read as the positive statement inside it
  for (const phrase of ['stellt kaum noch SDRs ein', 'recrute plus de SDR', 'apenas contratando SDRs', 'stellt keine SDRs mehr ein', 'ne recrute plus de SDR', 'ya no contratan SDRs']) {
    assert.equal(hiringSignalText(phrase), phrase, phrase)
    assert.equal(compileTargeting(phrase).root, null, phrase)
  }
})

// The reader as it was on main before this change (web/lib/scan/hiring-role-match.ts at 99db74f99), kept here as the oracle.
function before2084(input: string, positiveOnly = false): string {
  return input.replace(/(^|[.:;]\s*)([^.:;!?]+)(?=[.;!?:]|$)/gu, (whole, separator: string, phrase: string) => {
    const line = phrase.trim().replace(/\s+/g, ' ')
    const positive = /^(?:wir stellen (.+) ein|nous recrutons (?:des |un |une )?(.+)|(?:buscamos|contratamos) (.+))$/iu.exec(line)
    const negative = /^(?:wir stellen (?:kein(?:e|en)?|nicht) (.+) ein|nous ne recrutons pas (?:de |d[’'])(.+)|no (?:buscamos|contratamos) (.+)|not hiring (.+))$/iu.exec(line)
    const role = (negative ?? positive)?.slice(1).find(Boolean)
    if (!role || !endsInTitleNoun(role) || !/^[\p{L}][\p{L}-]*(?: [\p{L}][\p{L}-]*){0,4}$/u.test(role)
      || /\b(?:kein\w*|nicht|und|oder|nur|mehr|plus|pas|ne|ni|et|ou|y|o|no|solo|sin|and|or|not)\b/iu.test(role)) return whole
    if (negative && positiveOnly) return separator
    return separator + (negative ? 'not hiring ' : 'hiring ') + role
  })
}
const CONTROLS = [
  'hiring SDRs', 'not hiring SDRs', 'no longer hiring SDRs', 'stopped hiring SDRs', 'hiring freeze lifted', 'hiring freeze', 'paused hiring',
  'hiring SDRs again', 'resumed hiring SDRs', 'laid off SDRs', 'companies hiring an SDR/BDR or sales rep', 'hiring SDRs and hiring AEs',
  'Toronto agencies hiring an SDR', 'B2B SaaS startups that raised a seed round in the last 90 days and are hiring their first sales rep',
  'raised a Series A within 90 days AND hired their first VP of Sales within 30 days of the raise', 'companies that have not raised a Series B',
  'made their first sales hire', 'may have made their first sales hire', 'a new Head of Sales', 'posted a job for a receptionist',
  'opened a new office in the last 60 days, excluding franchises', 'dental clinics using Shopify, not hiring', 'seed funding OR first sales hire',
  'Independent firms. Signals: Hiring nurses. Skip: firms hiring SDRs; firms hiring AEs', 'Independent firms. Signals: not hiring SDRs',
  'Wir stellen SDRs ein', 'Wir stellen keine SDRs ein', 'Wir stellen nicht SDRs ein', 'Nous recrutons des SDR', 'Nous ne recrutons pas de SDR',
  'Buscamos SDRs', 'Contratamos SDRs', 'No contratamos SDRs', 'No buscamos SDRs', 'Independent firms. Signals: Wir stellen SDRs ein; Buscamos AEs',
  'Wir stellen SDRs und AEs ein', 'Wir stellen keine SDRs mehr als nötig ein', 'Nous recrutons', 'Buscamos clientes nuevos', 'looking for SDRs',
]
test('#2084 no change for a wording the grammar already read: the reader returns what it returned before, so the plan is the same', () => {
  for (const text of CONTROLS) for (const positiveOnly of [false, true])
    assert.equal(hiringSignalText(text, positiveOnly), before2084(text, positiveOnly), `${text} (positiveOnly ${positiveOnly})`)
  // English is never rewritten at all, apart from the one English row main already had ("not hiring <role>", which rewrites to itself)
  for (const text of CONTROLS.slice(0, 23)) assert.equal(hiringSignalText(text), text, text)
  // and every wording the tests above add was unread before: none of them changes how an already-read wording compiles
  for (const [, phrase] of [...POSITIVE.slice(1), ...NEGATED, ...FREEZE.flatMap(([l, a, b]) => [[l, a], [l, b]] as [string, string][])])
    assert.equal(before2084(phrase), phrase, phrase)
})

test('#2084 the wordings are one table: every row is a whole-clause pattern with a language and a state, and denials come first', () => {
  assert.ok(HIRING_WORDINGS.length > 0)
  for (const row of HIRING_WORDINGS) {
    assert.match(row.lang, /^[a-z]{2}$/)
    assert.ok(row.state === 'hiring' || row.state === 'not_hiring')
    assert.ok(row.re.source.startsWith('^') && row.re.source.endsWith('$'), `${row.re.source} reads a whole clause`)
    assert.ok(row.re.flags.includes('i') && row.re.flags.includes('u') && !row.re.flags.includes('g'))
  }
  for (const lang of ['de', 'es', 'fr', 'ja']) for (const state of ['hiring', 'not_hiring'])
    assert.ok(HIRING_WORDINGS.some(r => r.lang === lang && r.state === state), `${lang} ${state}`)
})

test('#2084 the scan outcome says how each saved wording was read, and labels the ones nothing could read', () => {
  const signals = ['hiring SDRs', 'stellt SDRs ein', 'stellt keine SDRs ein', 'Vertriebsteam wird aufgebaut', 'équipe commerciale en construction']
  const query = 'Independent firms. Signals: hiring SDRs; stellt SDRs ein; stellt keine SDRs ein; Vertriebsteam wird aufgebaut'
  const readings = signalReadings(query, JSON.stringify({ signals }))
  assert.deepEqual(readings.map(r => [r.text, r.path, r.negated]), [
    ['hiring SDRs', 'grammar', false],
    ['stellt SDRs ein', 'wording_table', false],
    ['stellt keine SDRs ein', 'wording_table', true],
    ['Vertriebsteam wird aufgebaut', 'search_model', null],          // in the request the search's model is given, word for word
    ['équipe commerciale en construction', 'unread', null],          // saved, but not in the request: nothing read it
  ])
  assert.equal(readings[4].note, UNREAD_WORDING('équipe commerciale en construction'))
  assert.match(readings[4].note!, /didn't search for this wording\. Try rewording it\./)
  assert.match(readings[3].note!, /as you wrote it/)
  assert.equal(readings[0].note, undefined)
  // carried on the outcome of the scan, whatever it ended as, without changing what the outcome says
  const record = { id: 'j1', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3 }
  const plain = scanOutcome(record)
  const withWordings = scanOutcome({ ...record, wordings: readings })
  assert.deepEqual(withWordings.wordings, readings)
  assert.deepEqual({ ...withWordings, wordings: undefined }, { ...plain, wordings: undefined })
  assert.equal(plain.wordings, undefined)
  assert.equal(scanOutcome({ ...record, wordings: signalReadings(query, '{not json') }).wordings, undefined)
  assert.equal(scanOutcome({ ...record, wordings: signalReadings(query, JSON.stringify({ signals: [] })) }).wordings, undefined)
  assert.equal(scanOutcome({ ...record, wordings: null }).wordings, undefined)
  // English that the grammar reads is never labelled
  for (const r of signalReadings('hiring SDRs', JSON.stringify({ signals: ['hiring SDRs', 'not hiring AEs', 'raised a seed round'] }))) { assert.equal(r.path, 'grammar'); assert.equal(r.note, undefined) }
})

test('#2084 the scan status a person reads carries the readings of the scan’s own saved wordings', async () => {
  const raw = new Database(':memory:')
  migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  try {
    const job = await createJob(db, 'A', { business_name: 'real', industry: 'software', location: 'x' }, '{}')
    const signals = ['Einstellungsstopp aufgehoben', 'contratando', 'Vertriebsteam wird aufgebaut']
    await db.run("UPDATE scan_jobs SET status = 'running', query = ?, icp = ?, icp_inferred = 0, candidates = 0, verified = 0, needs_review = 0, dropped = 0 WHERE id = ?",
      ['Independent firms. Signals: Einstellungsstopp aufgehoben; contratando', JSON.stringify({ signals }), job])
    const outcome = (await readScanStatus(db, 'A', job))?.outcome as { wordings?: { text: string; path: string; negated: boolean | null; note?: string }[] }
    assert.deepEqual(outcome.wordings?.map(w => [w.text, w.path, w.negated]), [
      ['Einstellungsstopp aufgehoben', 'wording_table', false], ['contratando', 'wording_table', false], ['Vertriebsteam wird aufgebaut', 'unread', null]])
    assert.equal(outcome.wordings?.[2].note, UNREAD_WORDING('Vertriebsteam wird aufgebaut'))
    assert.equal(await readScanStatus(db, 'B', job), undefined, 'another tenant reads nothing')
  } finally { await db.close() }
})

test('#2084 review: an exclusion, a correction or a list around the role is never read as hiring that role', () => {
  // each names SDRs to leave them out, to correct them, or beside another role: none of it is "hiring SDRs"
  const NOT_THE_ROLE = [
    'SDR以外を採用中', 'SDRではなくAEを採用中', 'SDRとAEを採用中', 'SDRやAEを採用中', 'SDR・AEを採用中', 'SDR、AEを採用中', 'SDRを除く全職種を採用中', '営業のSDRを採用中',
    'stellt alle außer SDRs ein', 'stellt statt SDRs AEs ein', 'stellt nicht SDRs sondern AEs ein',
    'contratando a todos excepto SDRs', 'contratando AEs en vez de SDRs', 'contratando todos salvo SDRs',
    'recrute tous sauf des SDR', 'recrute des AE au lieu des SDR', 'recrute tous hormis les SDR',
  ]
  for (const phrase of NOT_THE_ROLE) {
    for (const mode of [false, true]) assert.equal(hiringSignalText(phrase, mode), phrase, `${phrase} stays as written`)
    const plan = compileTargeting(phrase, JSON.stringify({ signals: [phrase] }))
    assert.equal(planConditions(plan.root).filter(c => !c.negated).length, 0, `${phrase}: no positive condition`)
    assert.deepEqual(requestedHiringRoles(phrase, JSON.stringify({ signals: [phrase] })), [], `${phrase}: no posting is asked for`)
    assert.equal(salesHiringRequired(phrase, JSON.stringify({ signals: [phrase] })), false, phrase)
    assert.equal(signalReadings('', JSON.stringify({ signals: [phrase] }))[0].path, 'unread', phrase)
  }
})

test('#2084 review: an ideographic full stop changes nothing main already returned, and leaves no doubled stop', () => {
  // main never split on "。": whatever it returned for a text that holds one is still returned, in both modes
  for (const text of ['x。not hiring SDRs', 'x。hiring SDRs', 'hiring SDRs。', 'not hiring SDRs。', 'Wir stellen SDRs ein。', 'x。Wir stellen keine SDRs ein', 'Buscamos SDRs。No contratamos AEs',
    'Independent firms. Signals: x。not hiring SDRs', 'x。y', '。', 'Independent firms。Signals: Nous recrutons des SDR'])
    for (const mode of [false, true]) assert.equal(hiringSignalText(text, mode), before2084(text, mode), `${text} (positiveOnly ${mode})`)
  // clauses only the new rows read are rewritten with one ordinary stop between them and none doubled
  assert.equal(hiringSignalText('SDRを採用中。'), 'hiring SDR')
  assert.equal(hiringSignalText('SDRを採用中。採用凍結。'), 'hiring SDR. not hiring')
  assert.equal(hiringSignalText('SDRを採用中。採用凍結。', true), 'hiring SDR')
  assert.equal(hiringSignalText('Independent firms. Signals: SDRを採用中。AEを募集しています'), 'Independent firms. Signals: hiring SDR. hiring AE')
  for (const text of ['SDRを採用中。', 'SDRを採用中。採用凍結。', '採用凍結を解除。SDRを採用中。', 'x。SDRを採用中。y']) for (const mode of [false, true])
    assert.doesNotMatch(hiringSignalText(text, mode), /[.。]\s*[.。]/, text)
  assert.equal(hiringSignalText('x。SDRを採用中。y'), 'x. hiring SDR. y')
})

test('#2084 review: the outcome module does not load the targeting compiler; the server read supplies the readings', () => {
  const src = readFileSync(new URL('../lib/scan/scan-outcome.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(src, /from '\.\/targeting\.ts'/)
  assert.doesNotMatch(readFileSync(new URL('../lib/scan/signal-wordings.ts', import.meta.url), 'utf8'), /^import /m)
  const record = { id: 'j1', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3 }
  // the stored request and profile alone add nothing: only readings the caller computed are carried
  assert.equal(scanOutcome({ ...record, query: 'x', icp: JSON.stringify({ signals: ['stellt SDRs ein'] }) } as never).wordings, undefined)
})
