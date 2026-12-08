// A second writer on its own thread and its own connection, for test/sqlite-write-transactions.test.ts. better-sqlite3
// is synchronous, so a lock held while the main thread works has to be held by another thread.
//   hold:  takes the write lock (BEGIN IMMEDIATE + one write), raises flag[0], keeps it holdMs, commits.
//   count: after flag[0] is raised, runs `rounds` read-then-write transactions through the app's helper (sqliteDb.tx),
//          each adding 1 to the counter it just read, and reports how many committed and what failed.
import { parentPort, workerData } from 'node:worker_threads'
import Database from 'better-sqlite3'
import { sqliteDb } from '../../lib/db/client.ts'

const d = workerData as { mode: 'hold' | 'count'; file: string; flag: SharedArrayBuffer; holdMs?: number; rounds?: number }
const flag = new Int32Array(d.flag)
const handle = new Database(d.file) // the driver's default lock wait (5000 ms), as the app's connection has

if (d.mode === 'hold') {
  handle.exec("BEGIN IMMEDIATE; INSERT INTO other (v) VALUES ('held')")
  Atomics.store(flag, 0, 1); Atomics.notify(flag, 0)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d.holdMs ?? 300)
  handle.exec('COMMIT')
  handle.close()
  parentPort!.postMessage({ done: true })
} else {
  Atomics.wait(flag, 0, 0, 10_000)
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
