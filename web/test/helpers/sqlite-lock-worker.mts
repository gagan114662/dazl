// A second writer on its own thread and its own connection, for test/sqlite-write-transactions.test.ts. better-sqlite3
// is synchronous, so a lock held while the main thread works has to be held by another thread.
// Shared Int32Array: [0] HELD / GO, [1] RELEASE, [2] COMMITTING, [3] READY count.
//   hold:  takes the write lock (BEGIN IMMEDIATE + one write), raises [0], keeps the lock until [1] is raised or holdMs
//          passed, raises [2], commits.
//   count: adds 1 to [3] once its connection is open, waits for [0], then runs `rounds` read-then-write transactions
//          through the app's helper (sqliteDb.tx), each adding 1 to the counter it just read; reports commits and errors.
import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { sqliteDb } from '../../lib/db/client.ts'

const d = workerData as { mode: 'hold' | 'count'; file: string; flag: SharedArrayBuffer; holdMs?: number; rounds?: number }
const flag = new Int32Array(d.flag)
const handle = new Database(d.file) // the driver's default lock wait (5000 ms), as the app's connection has

if (d.mode === 'hold') {
  handle.exec("BEGIN IMMEDIATE; INSERT INTO other (v) VALUES ('held')")
  Atomics.store(flag, 0, 1); Atomics.notify(flag, 0)
  Atomics.wait(flag, 1, 0, d.holdMs ?? 400)
  Atomics.store(flag, 2, 1)
  handle.exec('COMMIT')
  handle.close()
  parentPort!.postMessage({ done: true })
} else {
  Atomics.add(flag, 3, 1); Atomics.notify(flag, 3)
  Atomics.wait(flag, 0, 0, 20_000)
  const db = sqliteDb(handle)
  let ok = 0
  const errors: string[] = []
  for (let i = 0; i < (d.rounds ?? 0); i++) {
    try {
      await db.tx(function* (t) {
        const row = yield* t.get<{ n: number }>('SELECT n FROM counter WHERE id = 1')
        yield* t.run('UPDATE counter SET n = ? WHERE id = 1', [row!.n + 1])
      })
      ok++
    } catch (e) { errors.push(String((e as { code?: string }).code ?? (e as Error).message)) }
  }
  handle.close()
  parentPort!.postMessage({ ok, errors })
}
