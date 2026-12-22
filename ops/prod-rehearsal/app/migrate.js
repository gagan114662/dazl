// Rehearsal stand-in for the app's `npm run db:migrate` (ops/prod-rehearsal/rehearse.sh). The deploy runs it as the app user
// in the new release's web/ folder with that release's env loaded; it checks the env names a SQLite database the app user can
// write, and changes nothing.
'use strict'
const fs = require('node:fs')

const db = process.env.DB_PATH
if (!db) {
  console.error('rehearsal migrate: DB_PATH is not set in the release env')
  process.exit(1)
}
const head = Buffer.alloc(16)
const fd = fs.openSync(db, 'r+')
fs.readSync(fd, head, 0, 16, 0)
fs.closeSync(fd)
if (head.toString('latin1') !== 'SQLite format 3\u0000') {
  console.error(`rehearsal migrate: ${db} is not a SQLite database`)
  process.exit(1)
}
console.log(`rehearsal migrate: ${db} is a SQLite database the app user can write; nothing to migrate`)
