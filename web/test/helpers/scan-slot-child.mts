// One more "app process" for test/shared-limits-1396.test.ts: opens the same store file, takes CHILD_SLOTS scan slots
// (lib/scan/run-slots.ts), says so, and holds them until it is told to release (a line on stdin) or is killed.
import Database from 'better-sqlite3'
import { holdScanSlot } from '../../lib/scan/run-slots.ts'

const raw = new Database(process.env.CHILD_SQLITE!)
raw.pragma('busy_timeout = 10000')
const releases: (() => Promise<void>)[] = []
for (let i = 0; i < Number(process.env.CHILD_SLOTS); i++) {
  const r = await holdScanSlot(raw)
  if (r) releases.push(r)
}
process.stdout.write(`held ${releases.length}\n`)
process.stdin.once('data', async () => {
  await Promise.all(releases.map(r => r()))
  raw.close()
  process.stdout.write('released\n')
  process.exit(0)
})
setInterval(() => {}, 1_000) // stay alive, holding
