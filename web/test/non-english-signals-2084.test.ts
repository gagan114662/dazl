import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compileTargeting, evaluatePlan, planConditions, signalReadings } from '../lib/scan/targeting.ts'
import { endsInTitleNoun, hiringSignalText, requestedHiringRoles } from '../lib/scan/hiring-role-match.ts'
import { salesHiringRequired } from '../lib/scan/sales-hiring-required.ts'
import { firstSearchBrief, welcomeQuery } from '../lib/welcome.ts'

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
