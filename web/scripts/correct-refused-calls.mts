// Operator tool (GetFoolish/dazl-qa#48): release the reservation of searches that were held as billed although the model
// provider refused them before running anything. Not reachable from the web app. The rule, what it changes and why the
// operator must state the evidence are in lib/ops/refused-call-correction.ts.
// DRY RUN by default: prints what the stored rows hold for each named search and whether it qualifies, and changes nothing.
//
//   cd web && DAZL_DB_PATH=<sqlite file> node --experimental-strip-types scripts/correct-refused-calls.mts \
//     --jobs <scan id>,<scan id> --evidence "<how the provider's refusal is known, 20+ chars>" [--write --record <file to save the record in>]
//
// With --write each qualifying search is corrected in its own transaction and the record (the rule, the evidence, and for
// each search what was stored and what was released) is saved to --record, which must not exist yet. Running it again
// changes nothing and reports the searches as already corrected. Take a backup of the database file first.
import Database from 'better-sqlite3'
import { existsSync, writeFileSync } from 'node:fs'
import { sqliteDb } from '../lib/db/client.ts'
import { correctRefusedCalls } from '../lib/ops/refused-call-correction.ts'

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined }
const file = process.env.DAZL_DB_PATH, jobs = (arg('jobs') ?? '').split(',').map(s => s.trim()).filter(Boolean), evidence = arg('evidence') ?? ''
const write = process.argv.includes('--write'), record = arg('record')
if (!file || !jobs.length) { console.error('usage: DAZL_DB_PATH=<sqlite file> ... --jobs <id>,<id> --evidence "<text>" [--write --record <file>]'); process.exit(2) }
if (write && (!record || existsSync(record))) { console.error('--write needs --record <a file that does not exist yet>: the record of the correction is saved there'); process.exit(2) }
const raw = new Database(file, { fileMustExist: true })
try {
  const r = await correctRefusedCalls(sqliteDb(raw), jobs, { write, evidence })
  const text = JSON.stringify(r, null, 2)
  if (write) writeFileSync(record!, text + '\n', { flag: 'wx', mode: 0o600 })
  console.log(text)
  console.log(write ? `record saved to ${record}` : 'dry run: nothing changed. Re-run with --write --record <file> to release the searches that qualify.')
} catch (e) { console.error(e instanceof Error ? e.message : 'failed'); process.exit(1) } finally { raw.close() }
