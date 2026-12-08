// Operator tool (GetFoolish/dazl-qa#48): release the reservation of searches that were held as billed although the model
// provider refused them before running anything. Not reachable from the web app. The rule, the order of the steps and what
// is changed are in lib/ops/refused-call-correction.ts.
// DRY RUN by default: prints what the stored rows hold for each named search and whether it qualifies, and changes nothing.
//
//   cd web && DAZL_DB_PATH=<sqlite file> node --experimental-strip-types scripts/correct-refused-calls.mts \
//     --run "<scan id>=<provider status>,<provider error type>,<where that was read, 20 to 120 characters>" [--run "..."] \
//     [--write --operator "<who is running this>" --record <file to save the record in; must not exist>]
//
// Each search needs its own --run: the provider's status and error type must be a pair that proves nothing ran (a 5xx, a 429
// or anything else is refused). With --write the order is: check the arguments, save the intent record, apply every
// qualifying search in one transaction that also writes an audit row per search (who, when, which rows, the evidence, before
// and after), then finalise the record. If the record cannot be saved, nothing is changed. Running it again changes nothing
// and says so. Take a backup of the database file first.
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { parseRunEvidence, runCorrection, type RunEvidence } from '../lib/ops/refused-call-correction.ts'

const args = process.argv.slice(2)
const all = (n: string) => args.flatMap((a, i) => a === `--${n}` && args[i + 1] !== undefined ? [args[i + 1]] : [])
const USAGE = 'usage: DAZL_DB_PATH=<sqlite file> ... --run "<scan id>=<status>,<error type>,<reference>" [--run ...] [--write --operator "<name>" --record <new file>]'
const file = process.env.DAZL_DB_PATH, stated = all('run'), runs = stated.map(parseRunEvidence)
const write = args.includes('--write'), record = all('record')[0], operator = all('operator')[0]
if (!file || !stated.length || runs.some(r => r === null)) { console.error(USAGE); process.exit(2) }
const raw = new Database(file, { fileMustExist: true })
try {
  const r = await runCorrection(sqliteDb(raw), { runs: runs as RunEvidence[], write, operator, record })
  console.log(JSON.stringify(r, null, 2))
  console.log(r.state === 'dry_run' ? 'dry run: nothing changed. Re-run with --write --operator <name> --record <file> to release the searches that qualify.'
    : r.state === 'nothing_changed' ? `nothing changed: no named search qualified or all were already corrected. Record saved to ${record}`
    : `released ${r.results.filter(x => x.outcome === 'released').length} search(es). Record saved to ${record}; audit rows written in the database.`)
} catch (e) { console.error(e instanceof Error ? e.message : 'failed'); process.exit(1) } finally { raw.close() }
