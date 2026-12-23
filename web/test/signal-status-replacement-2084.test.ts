import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import vm from 'node:vm'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../lib/scan/store-db.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { signalReadings } from '../lib/scan/targeting.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'

const wording = 'Eröffnet einen neuen Standort'
const reviewedNote = `“${wording}”: the search model receives this wording as written if the search runs. It could not be turned into a condition dazl checks, so no lead is counted as proven by it; reword it to have it checked`

test('#2084: a saved reviewed signal is attributed to the model without claiming that a pending search ran', async () => {
  const raw = new Database(':memory:')
  migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  try {
    const icp = JSON.stringify({ summary: 'Independent firms', signals: ['hiring SDRs', wording] })
    const id = await createQueryJob(db, 'A', { query: 'Independent firms', icp, icpReviewed: true })
    const status = await readScanStatus(db, 'A', id)
    assert.deepEqual(status?.outcome.wordings, [
      { text: 'hiring SDRs', path: 'grammar', negated: false },
      { text: wording, path: 'search_model', negated: null, note: reviewedNote },
    ])
    await db.run("UPDATE scan_jobs SET status = 'running' WHERE id = ?", [id])
    await db.run("UPDATE scan_jobs SET status = 'done' WHERE id = ?", [id])
    const finished = await readScanStatus(db, 'A', id)
    assert.deepEqual(finished?.outcome.wordings, status?.outcome.wordings)
    const source = readFileSync(new URL('../app/app/leads/signal-notes.tsx', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } })
    const exports = {} as { default: ComponentType<{ wordings: unknown }> }
    vm.runInNewContext(outputText, { exports, require: createRequire(import.meta.url) })
    const render = (wordings: unknown) => renderToStaticMarkup(createElement(exports.default, { wordings }))
    const html = render(finished?.outcome.wordings)
    assert.match(html, /One buying signal needs rewording/)
    assert.ok(html.includes(wording))
    assert.match(html, /href="\/app\/business"/)
    for (const noAction of [null, undefined, [], [{ text: 'hiring SDRs', path: 'grammar', negated: false }]]) assert.equal(render(noAction), '')
    assert.equal(await readScanStatus(db, 'B', id), undefined)
    for (const origin of [1, 2, 3, null]) {
      await db.run('UPDATE scan_jobs SET icp_inferred = ? WHERE id = ?', [origin, id])
      const background = await readScanStatus(db, 'A', id)
      assert.deepEqual(background?.outcome.wordings?.[1], { text: wording, path: 'unread', negated: null })
    }
    await db.run('UPDATE scan_jobs SET icp_inferred = 3, query = ? WHERE id = ?', [`Independent firms. ${wording}`, id])
    assert.deepEqual((await readScanStatus(db, 'A', id))?.outcome.wordings?.[1], { text: wording, path: 'search_model', negated: null, note: reviewedNote })
    await db.run('UPDATE scan_jobs SET icp_inferred = 0, query = ? WHERE id = ?', ['Independent firms', id])
    assert.deepEqual((await readScanStatus(db, 'A', id))?.outcome.wordings?.[1], {
      text: wording, path: 'unread', negated: null,
      note: `“${wording}”: this wording couldn't be turned into a search; try rewording it`,
    })
  } finally {
    await db.close()
  }
})

test('#2084: status reports the wordings saved for its own search', async () => {
  const raw = new Database(':memory:')
  migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  try {
    const signals = ['Einstellungsstopp aufgehoben', 'contratando', 'Vertriebsteam wird aufgebaut']
    const id = await createQueryJob(db, 'A', {
      query: 'Independent firms. Signals: Einstellungsstopp aufgehoben; contratando',
      icp: JSON.stringify({ summary: 'Independent firms', signals }),
    })
    await db.run('UPDATE scan_jobs SET icp_inferred = 0 WHERE id = ?', [id])
    const status = await readScanStatus(db, 'A', id)
    assert.deepEqual(status?.outcome.wordings, [
      { text: signals[0], path: 'wording_table', negated: false },
      { text: signals[1], path: 'wording_table', negated: false },
      { text: signals[2], path: 'unread', negated: null, note: '“Vertriebsteam wird aufgebaut”: this wording couldn\'t be turned into a search; try rewording it' },
    ])
    assert.equal(await readScanStatus(db, 'B', id), undefined)
  } finally {
    await db.close()
  }
})

test('#2084: an outcome carries the saved signal paths without changing the rest of the outcome', () => {
  const query = 'Independent firms. Signals: hiring SDRs; stellt SDRs ein; stellt keine SDRs ein; Vertriebsteam wird aufgebaut'
  const readings = signalReadings(query, JSON.stringify({ signals: ['hiring SDRs', 'stellt SDRs ein', 'stellt keine SDRs ein', 'Vertriebsteam wird aufgebaut', 'équipe commerciale en construction'] }))
  assert.deepEqual(readings.map(r => [r.text, r.path, r.negated]), [
    ['hiring SDRs', 'grammar', false],
    ['stellt SDRs ein', 'wording_table', false],
    ['stellt keine SDRs ein', 'wording_table', true],
    ['Vertriebsteam wird aufgebaut', 'search_model', null],
    ['équipe commerciale en construction', 'unread', null],
  ])
  assert.equal(readings[3].note, '“Vertriebsteam wird aufgebaut”: the search model receives this wording as written if the search runs. It could not be turned into a condition dazl checks, so no lead is counted as proven by it; reword it to have it checked')
  assert.equal(readings[4].note, '“équipe commerciale en construction”: this wording couldn\'t be turned into a search; try rewording it')
  for (const r of readings.slice(0, 3)) assert.equal(r.note, undefined)
  const record = { id: 'j1', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3 }
  const plain = scanOutcome(record)
  const withWordings = scanOutcome({ ...record, wordings: readings })
  assert.deepEqual(withWordings.wordings, readings)
  assert.deepEqual({ ...withWordings, wordings: undefined }, { ...plain, wordings: undefined })
  assert.equal(plain.wordings, undefined)
  assert.equal(scanOutcome({ ...record, wordings: signalReadings(query, '{not json') }).wordings, undefined)
  assert.equal(scanOutcome({ ...record, wordings: signalReadings(query, JSON.stringify({ signals: [] })) }).wordings, undefined)
  assert.equal(scanOutcome({ ...record, wordings: null }).wordings, undefined)
  for (const r of signalReadings('hiring SDRs', JSON.stringify({ signals: ['hiring SDRs', 'not hiring AEs', 'raised a seed round'] }))) {
    assert.equal(r.path, 'grammar')
    assert.equal(r.note, undefined)
  }
})
