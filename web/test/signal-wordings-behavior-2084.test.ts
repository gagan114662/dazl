import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readHiringWording } from '../lib/scan/signal-wordings.ts'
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
