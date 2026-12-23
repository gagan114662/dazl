import { test } from 'node:test'
import assert from 'node:assert/strict'
import { HIRING_WORDINGS, readHiringWording } from '../lib/scan/signal-wordings.ts'
import { endsInTitleNoun } from '../lib/scan/hiring-role-match.ts'

test('#2084: multilingual hiring and denial clauses are read as whole clauses', () => {
  const cases: [string, 'hiring' | 'not_hiring', string | null][] = [
    ['not hiring SDRs', 'not_hiring', 'SDRs'],
    ['Wir stellen keine SDRs ein', 'not_hiring', 'SDRs'],
    ['stellt keine SDRs ein', 'not_hiring', 'SDRs'],
    ['hat aufgehört, SDRs einzustellen', 'not_hiring', 'SDRs'],
    ['Einstellungsstopp', 'not_hiring', null],
    ['Wir stellen SDRs ein', 'hiring', 'SDRs'],
    ['stellt SDRs ein', 'hiring', 'SDRs'],
    ['stellt ein', 'hiring', null],
    ['Einstellungsstopp aufgehoben', 'hiring', null],
    ['Nous ne recrutons pas de SDR', 'not_hiring', 'SDR'],
    ['ne recrute pas de SDR', 'not_hiring', 'SDR'],
    ['a cessé de recruter des SDR', 'not_hiring', 'SDR'],
    ['gel des embauches', 'not_hiring', null],
    ['Nous recrutons des SDR', 'hiring', 'SDR'],
    ['recrute des SDR', 'hiring', 'SDR'],
    ['gel des embauches levé', 'hiring', null],
    ['No contratamos SDRs', 'not_hiring', 'SDRs'],
    ['no está contratando SDRs', 'not_hiring', 'SDRs'],
    ['dejó de contratar SDRs', 'not_hiring', 'SDRs'],
    ['congelación de contrataciones', 'not_hiring', null],
    ['Contratamos SDRs', 'hiring', 'SDRs'],
    ['están contratando SDRs', 'hiring', 'SDRs'],
    ['contratando', 'hiring', null],
    ['congelación de contrataciones levantada', 'hiring', null],
    ['SDRを採用していない', 'not_hiring', 'SDR'],
    ['SDRの採用を停止', 'not_hiring', 'SDR'],
    ['採用凍結', 'not_hiring', null],
    ['SDRを採用中', 'hiring', 'SDR'],
    ['採用凍結を解除', 'hiring', null],
  ]
  for (const row of HIRING_WORDINGS) {
    assert.match(row.lang, /^[a-z]{2}$/)
    assert.ok(row.state === 'hiring' || row.state === 'not_hiring')
    assert.equal(row.re.ignoreCase, true)
    assert.equal(row.re.unicode, true)
    assert.equal(row.re.global, false)
    assert.ok(row.re.source.startsWith('^') && row.re.source.endsWith('$'))
    const witnesses = cases.filter(([clause, state]) => state === row.state && row.re.test(clause))
    assert.ok(witnesses.length > 0, `a supported ${row.lang} ${row.state} wording has a behavior fixture`)
    for (const [clause] of witnesses) {
      for (const input of [`@ ${clause}`, `${clause} (quoted only)`]) {
        const match = row.re.exec(input)
        if (match) assert.equal(match[0], input)
      }
      assert.equal(row.re.test(clause.toUpperCase()), true)
      assert.equal(row.re.test(clause), true)
    }
  }
  for (const lang of ['de', 'es', 'fr', 'ja']) for (const state of ['hiring', 'not_hiring']) {
    assert.ok(HIRING_WORDINGS.some(row => row.lang === lang && row.state === state))
  }
  for (const [clause, state, role] of cases) {
    assert.deepEqual(readHiringWording(clause, endsInTitleNoun), { state, role }, clause)
    assert.equal(readHiringWording(`@ ${clause}`, endsInTitleNoun), null, clause)
    assert.equal(readHiringWording(`${clause} (quoted only)`, endsInTitleNoun), null, clause)
    assert.deepEqual(readHiringWording(`  ${clause}  `, endsInTitleNoun), { state, role }, clause)
    assert.deepEqual(readHiringWording(clause.toUpperCase(), endsInTitleNoun), { state, role: role?.toUpperCase() ?? null }, clause)
    assert.deepEqual(readHiringWording(clause, endsInTitleNoun), { state, role }, clause)
  }
  assert.deepEqual(readHiringWording('ſtellt SDRs ein', endsInTitleNoun), { state: 'hiring', role: 'SDRs' })
  assert.equal(readHiringWording('stellt keine SDRs mehr ein', endsInTitleNoun), null)
  assert.deepEqual(readHiringWording('stellt keine SDRs ein', endsInTitleNoun), { state: 'not_hiring', role: 'SDRs' })
  assert.equal(readHiringWording('stellt keine SDRs ein', () => false), null)
})
